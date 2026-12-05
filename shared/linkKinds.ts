// The `#open/<kind>/` link registry: every kind a link may name, its params'
// validation and its label. cc owns it — a plugin's manifest `handles` may only
// name a kind listed here (src/plugins/manifest.ts), the server resolves each
// kind (src/links/kinds.ts) and the web dispatches by it (web/src/features/links/).
// DOM-free and node-free: imported by the server, the web and the node tests.
// The link form and the param rules are documented in docs/plugin-ui.md → Open links.

/** The link verbs; `open` is the only one. */
export const LINK_VERBS = ['open'] as const;
export type LinkVerb = (typeof LINK_VERBS)[number];

export type LinkParseResult<P> = { ok: true; params: P } | { ok: false; reason: string };

export interface LinkKindSpec<P> {
  kind: string;
  /** The thing a link of this kind names, for the picker title and the toast reasons. */
  noun: string;
  /** Strict shape validation of a link's query: an unknown or repeated param is a refusal. */
  parse(params: URLSearchParams): LinkParseResult<P>;
  /** The text a toast shows and the clipboard receives. */
  label(p: P): string;
}

/** A parsed `#open/file/` link. */
export type FileLinkParams = {
  project: string | null;
  worktree: string | null;
  path: string;
  line: number | null;
  endLine: number | null;
  col: number | null;
  endCol: number | null;
};

/** What a `file` handler receives: the link resolved by cc. `root` and `absPath` are absolute on `system`. */
export type FileTarget = {
  project: string | null;
  worktree: string | null;
  system: string;
  remoteId: string | null;
  /** The worktree checkout or the project's main checkout; null when no project contains the path. */
  root: string | null;
  /** '/'-separated relative to `root` when `project` is set; absolute when not. */
  path: string;
  absPath: string;
  line: number | null;
  endLine: number | null;
  col: number | null;
  endCol: number | null;
};

const FILE_PARAMS = ['project', 'worktree', 'path', 'line', 'endLine', 'col', 'endCol'] as const;

/** A path absolute in either host flavour; the server re-checks against its own host. */
const looksAbsolute = (p: string) => p.startsWith('/') || p.startsWith('\\\\') || /^[A-Za-z]:[\\/]/.test(p);

/** Whether a relative '/'-separated path climbs above its root, read lexically. */
function escapesRoot(p: string): boolean {
  let depth = 0;
  for (const seg of p.split('/')) {
    if (seg === '..') depth--;
    else if (seg !== '' && seg !== '.') depth++;
    if (depth < 0) return true;
  }
  return false;
}

function positiveInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

/** The params of `q`, each read once; a refusal names an unknown or repeated one. */
function strictParams(q: URLSearchParams, allowed: readonly string[]): LinkParseResult<Map<string, string>> {
  const out = new Map<string, string>();
  for (const [k, v] of q) {
    if (!allowed.includes(k)) return { ok: false, reason: `unknown parameter '${k}'` };
    if (out.has(k)) return { ok: false, reason: `parameter '${k}' is given more than once` };
    out.set(k, v);
  }
  return { ok: true, params: out };
}

function parseFile(q: URLSearchParams): LinkParseResult<FileLinkParams> {
  const read = strictParams(q, FILE_PARAMS);
  if (!read.ok) return read;
  const m = read.params;
  const fail = (reason: string): LinkParseResult<FileLinkParams> => ({ ok: false, reason });
  const project = m.get('project') ?? null;
  const worktree = m.get('worktree') ?? null;
  const path = m.get('path') ?? '';
  if (project === '') return fail("'project' must not be empty");
  if (worktree !== null && (worktree === '' || project === null)) return fail("'worktree' requires 'project'");
  if (path === '') return fail("'path' is required");
  if (path.includes('\0')) return fail("'path' must not contain NUL");
  if (project !== null) {
    if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) return fail("'path' must be relative when 'project' is given");
    if (path.includes('\\')) return fail("'path' must be '/'-separated");
    if (escapesRoot(path)) return fail('path escapes the project root');
  } else if (!looksAbsolute(path)) {
    return fail("'path' must be absolute when no 'project' is given");
  }
  const num = (key: string): number | null | false => {
    const raw = m.get(key);
    if (raw === undefined) return null;
    return positiveInt(raw) ?? false;
  };
  const line = num('line');
  const endLine = num('endLine');
  const col = num('col');
  const endCol = num('endCol');
  if (line === false) return fail("'line' must be an integer ≥ 1");
  if (endLine === false) return fail("'endLine' must be an integer ≥ 1");
  if (col === false) return fail("'col' must be an integer ≥ 1");
  if (endCol === false) return fail("'endCol' must be an integer ≥ 1");
  if (endLine !== null && line === null) return fail("'endLine' requires 'line'");
  if (endLine !== null && line !== null && endLine < line) return fail("'endLine' must be ≥ 'line'");
  if (col !== null && line === null) return fail("'col' requires 'line'");
  if (endCol !== null && col === null) return fail("'endCol' requires 'col'");
  const oneLine = endLine === null || endLine === line;
  if (endCol !== null && col !== null && oneLine && endCol < col) return fail("'endCol' must be ≥ 'col' on a one-line range");
  return { ok: true, params: { project, worktree, path, line, endLine, col, endCol } };
}

export const fileKind: LinkKindSpec<FileLinkParams> = {
  kind: 'file',
  noun: 'file',
  parse: parseFile,
  label: ({ path, line, endLine }) =>
    line === null ? path : `${path}:${line}${endLine !== null && endLine !== line ? `-${endLine}` : ''}`,
};

export const LINK_KINDS = { file: fileKind } as const;
export type LinkKind = keyof typeof LINK_KINDS;
/** The parsed params of kind `K`. */
export type LinkParamsOf<K extends LinkKind> = (typeof LINK_KINDS)[K] extends LinkKindSpec<infer P> ? P : never;

/** The kind named `kind`, or null for one the registry does not list. */
export function linkKind(kind: string): (typeof LINK_KINDS)[LinkKind] | null {
  return Object.hasOwn(LINK_KINDS, kind) ? LINK_KINDS[kind as LinkKind] : null;
}

export function isLinkVerb(v: unknown): v is LinkVerb {
  return typeof v === 'string' && (LINK_VERBS as readonly string[]).includes(v);
}

// ── /api/links/* wire shapes (docs/protocol/rest.md → Links) ──────────────

/** The body of every /api/links/* call; `open` adds `pluginId`. */
export type LinkRequest = { verb: LinkVerb; kind: LinkKind; params: Record<string, string> };
export type LinkOpenRequest = LinkRequest & { pluginId: string };
/** A willing handler, as the picker lists it. */
export type LinkHandlerInfo = { id: string; name: string; navLabel: string | null; icon: string | null };
export type LinkResolveResponse = { target: FileTarget; label: string };
export type LinkQueryResponse = LinkResolveResponse & { asked: number; handlers: LinkHandlerInfo[] };
export type LinkOpenResponse = { result: 'route'; hash: string } | { result: 'handled' };
