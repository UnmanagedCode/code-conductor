// The one implementation of "make this dir import its CONVENTIONS.md". Two
// entry points over one writer: `.conduct` (src/conduct.ts) imports from its own
// CLAUDE.md; every project (src/projectClaudeMd.ts) imports from CLAUDE.md when
// that already says so and from the untracked CLAUDE.local.md otherwise, so
// cc never dirties a tracked file. A CONVENTIONS.md nothing imports delivers
// nothing. The content half (withConventionsImport) is also what
// src/conventionsCheckout.ts compares a working-tree CLAUDE.md or
// CLAUDE.local.md against to tell cc's own write from a hand edit — so it must
// stay the writer's exact output.
//
// migrations/0031-conduct-conventions-import.mjs duplicates the literal and the
// prepend shape (built-ins only — see migrations/migrations.md); all three must
// emit the identical line (for LF input) so a migrated install and a fresh
// ensure converge. Into a CRLF file the line is written CRLF, so the file is
// never mixed; the migration only touches cc's own LF `.conduct/CLAUDE.md`.

import path from 'node:path';
import { eolOf } from './lineEndings.ts';
import type { System } from './systems/system.ts';
import { errCode } from '../shared/basics.ts';

const CONVENTIONS_IMPORT_LINE = '@CONVENTIONS.md';

// Guarantee `file` carries a line whose trim() is exactly the import. Three
// branches, and the third is what makes this safe to run on boot, on the
// Conduct-tap ensure route, on resume-restart and on every project
// regeneration:
//   - absent            → create with the import alone;
//   - present, no import → PREPEND it, every existing byte kept below (the file
//                          may be the user's own; nothing here may rewrite it);
//   - present, imported  → NO WRITE AT ALL, so repeat ensures cause no mtime
//                          churn.
// Detection is line-level, not substring: prose mentioning the filename must
// not read as an import.
async function ensureImportIn(system: System, target: string): Promise<void> {
  let existing: string | null = null;
  try {
    // Exclusive create so a concurrent ensure can't clobber a file that appeared
    // between a read and a write; EEXIST just means "someone got here first,
    // re-read it".
    await system.writeFile(target, `${CONVENTIONS_IMPORT_LINE}\n`, { exclusive: true });
    return;
  } catch (e) {
    if (errCode(e) !== 'EEXIST') throw e;
    existing = await system.readFile(target);
  }
  const next = withConventionsImport(existing);
  if (next !== null) await system.writeFile(target, next, { atomic: true });
}

// `.conduct`'s channel: the import lives in `<dir>/CLAUDE.md`, which cc owns there.
export async function ensureClaudeMdImport(system: System, dir: string): Promise<void> {
  await ensureImportIn(system, path.join(dir, 'CLAUDE.md'));
}

// A project's channel: the tracked `CLAUDE.md` is the user's, so cc never writes
// it. If it already imports, nothing is written; otherwise the import goes in
// the untracked `CLAUDE.local.md`, which the CLI loads the same way.
export async function ensureProjectConventionsImport(system: System, dir: string): Promise<void> {
  let claudeMd: string | null = null;
  try { claudeMd = await system.readFile(path.join(dir, 'CLAUDE.md')); }
  catch (e) { if (errCode(e) !== 'ENOENT') throw e; }
  if (claudeMd !== null && hasConventionsImport(claudeMd)) return;
  await ensureImportIn(system, path.join(dir, 'CLAUDE.local.md'));
}

// Does `text` carry the import as a line of its own?
export function hasConventionsImport(text: string): boolean {
  return text.split('\n').some(line => line.trim() === CONVENTIONS_IMPORT_LINE);
}

// The bytes the import writers put in a CLAUDE.md or CLAUDE.local.md holding
// `existing` (null: absent), or null when they write nothing.
export function withConventionsImport(existing: string | null): string | null {
  if (existing === null) return `${CONVENTIONS_IMPORT_LINE}\n`;
  if (hasConventionsImport(existing)) return null;
  return `${CONVENTIONS_IMPORT_LINE}${eolOf(existing)}${existing}`;
}
