// The `--json-schema` contract's code: reading the schema, extracting the
// root's final message as JSON, and capping the errors sent back. The schema
// subset is src/mcp/jsonSchemaSubset.ts's. Contract and per-reason result
// table: docs/protocol/headless.md → Structured output.

import { promises as fs } from 'node:fs';
import { checkSchema, validate } from '../mcp/jsonSchemaSubset.ts';
import { errMsg } from '../../shared/basics.ts';

export type JsonSchema = Record<string, unknown>;
export interface StructuredOutput { schema: JsonSchema; retries: number }

// At most this many error lines go back to the root, each cut to this many characters.
export const SCHEMA_ERROR_LINES = 10;
export const SCHEMA_ERROR_LINE_CHARS = 300;

// `source`: inline JSON, or `@<path>` read through `readFile` (cwd-relative, as --prompt-file).
export async function readJsonSchema(
  source: string,
  { readFile = (p) => fs.readFile(p, 'utf8') }: { readFile?: (p: string) => Promise<string> } = {},
): Promise<{ kind: 'schema'; schema: JsonSchema } | { kind: 'usage'; message: string }> {
  let text = source;
  let label = '--json-schema';
  if (source.startsWith('@')) {
    const path = source.slice(1);
    if (path === '') return { kind: 'usage', message: '--json-schema @ needs a path' };
    try { text = await readFile(path); }
    catch (e) { return { kind: 'usage', message: `cannot read --json-schema file ${path}: ${errMsg(e)}` }; }
    label = `--json-schema @${path}`;
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch (e) { return { kind: 'usage', message: `${label} is not valid JSON: ${errMsg(e)}` }; }
  try { checkSchema(parsed); }
  catch (e) { return { kind: 'usage', message: `--json-schema is outside the supported subset: ${errMsg(e)}` }; }
  return { kind: 'schema', schema: parsed as JsonSchema };
}

const FENCE = /^```json[ \t]*\r?\n([\s\S]*?)\r?\n```$/;

// The trimmed final message as bare JSON, or as exactly one ```json fenced
// block (the whole trimmed message), parsed and validated.
export function checkStructuredOutput(schema: JsonSchema, text: string | null): { ok: true; value: unknown } | { ok: false; errors: string[] } {
  const t = (text ?? '').trim();
  if (t === '') return { ok: false, errors: ['$: the final message has no text'] };
  const body = FENCE.exec(t)?.[1] ?? t;
  let value: unknown;
  try { value = JSON.parse(body); }
  catch (e) { return { ok: false, errors: [`$: not valid JSON (${errMsg(e)})`] }; }
  const errors = validate(schema, value);
  return errors.length === 0 ? { ok: true, value } : { ok: false, errors };
}

// The first SCHEMA_ERROR_LINES errors, each cut to SCHEMA_ERROR_LINE_CHARS (+ '…'),
// plus `… and <n> more` when errors were dropped.
export function capSchemaErrors(errors: readonly string[]): string[] {
  const out = errors.slice(0, SCHEMA_ERROR_LINES).map((e) => e.length > SCHEMA_ERROR_LINE_CHARS ? `${e.slice(0, SCHEMA_ERROR_LINE_CHARS)}…` : e);
  if (errors.length > SCHEMA_ERROR_LINES) out.push(`… and ${errors.length - SCHEMA_ERROR_LINES} more`);
  return out;
}
