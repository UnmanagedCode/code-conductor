// The server half of the link-kind registry: each kind in shared/linkKinds.ts
// paired with its resolver. The `satisfies` makes a kind added to LINK_KINDS
// without a resolver a typecheck failure. resolveLinkRequest is the one place a
// /api/links/* body is validated, parsed and resolved (src/routes/links.ts).
import { LINK_KINDS, isLinkVerb, linkKind, type FileTarget, type LinkKind, type LinkParamsOf, type LinkVerb } from '../../shared/linkKinds.ts';
import { isRecord } from '../../shared/basics.ts';
import { httpError } from '../httpError.ts';
import { resolveFileTarget } from './fileTarget.ts';

export const LINK_RESOLVERS = {
  file: { spec: LINK_KINDS.file, resolve: resolveFileTarget },
} satisfies { [K in LinkKind]: { spec: (typeof LINK_KINDS)[K]; resolve: (p: LinkParamsOf<K>) => Promise<FileTarget> } };

const invalid = (reason: string) => httpError(400, `invalid link: ${reason}`, { code: 'LINK_INVALID' });

export type ResolvedLink = { verb: LinkVerb; kind: LinkKind; target: FileTarget; label: string };

/** A `{verb, kind, params}` body resolved, or a 400 LINK_INVALID naming why; the resolver's own refusals pass through. */
export async function resolveLinkRequest(body: unknown): Promise<ResolvedLink> {
  const b = isRecord(body) ? body : {};
  if (!isLinkVerb(b.verb)) throw invalid(`unknown verb ${JSON.stringify(b.verb)}`);
  const spec = typeof b.kind === 'string' ? linkKind(b.kind) : null;
  if (!spec) throw invalid(`unknown kind ${JSON.stringify(b.kind)}`);
  const raw = b.params;
  if (!isRecord(raw) || !Object.values(raw).every(v => typeof v === 'string')) throw invalid("'params' must be an object of strings");
  const parsed = spec.parse(new URLSearchParams(raw as Record<string, string>));
  if (!parsed.ok) throw invalid(parsed.reason);
  const kind = spec.kind as LinkKind;
  const target = await LINK_RESOLVERS[kind].resolve(parsed.params);
  return { verb: b.verb, kind, target, label: spec.label({ ...target, path: target.absPath }) };
}
