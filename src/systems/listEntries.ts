// cc's reading of a `listEntries` answer (docs/systems-protocol.md §6.1): the
// frames gathered into one answer per requested path, and the mapping of those
// answers to what `lstat`, `readDir` and `readDirs` return. No I/O.
//
// What `lstat` and `readDir` refuse here — a tab or a newline they cannot take
// from their commands' output — they refuse so that both routes give a caller
// the same result.

import { SystemError, isBase64, isSystemErrorCode, type AnyFrame, type SystemErrorCode } from './protocol.ts';
import {
  kindFromMode, msFromNanos, typeBitsFor,
  type ReadDirsRequest, type ReadDirsResult, type SystemDirent, type SystemLstat,
} from './system.ts';

interface ListFailure { code: SystemErrorCode; message: string }

// One requested path's answer. No entry means the look-up failed; an entry
// beside a failure means the listing did.
export type ListAnswer = { children: SystemDirent[]; over: boolean } & (
  | { entry: SystemLstat; failure: ListFailure | null }
  | { entry: null; failure: ListFailure }
);

export class ListEntriesReader {
  readonly answers: ListAnswer[] = [];
  readonly #what: string;
  readonly #paths: number;
  readonly #maxBytes: number;
  #children: SystemDirent[] = [];
  // Decoded name and target bytes kept so far, which `maxBytes` fences.
  #bytes = 0;

  constructor(what: string, paths: number, maxBytes = Infinity) {
    this.#what = what;
    this.#paths = paths;
    this.#maxBytes = maxBytes;
  }

  // Takes one frame of the answer. The error is what fails the whole call.
  push(f: AnyFrame): SystemError | null {
    if (f.type === 'entry') return this.#child(f);
    if (f.type === 'pathResult') return this.#result(f);
    if (f.type !== 'end') return null;
    if (this.answers.length !== this.#paths) {
      return this.#bad(`${this.answers.length} results for ${this.#paths} paths`);
    }
    return null;
  }

  #child(f: AnyFrame): SystemError | null {
    if (this.answers.length === this.#paths) return this.#bad('an entry after the last result');
    const name = decodeName(f.nameB64);
    const entry = parseEntry(f);
    if (name === null || entry === null) return this.#bad(`entry ${JSON.stringify(f)}`);
    this.#children.push({ name, ...entry });
    return this.#keep(name, entry);
  }

  #result(f: AnyFrame): SystemError | null {
    if (this.answers.length === this.#paths) return this.#bad('a result past the last path');
    const entry = f.entry === undefined ? null : parseEntry(f.entry);
    if (f.entry !== undefined && entry === null) return this.#bad(`entry ${JSON.stringify(f.entry)}`);
    const failure = f.code === undefined ? null : {
      code: isSystemErrorCode(f.code) ? f.code : 'EUNKNOWN' as const,
      message: typeof f.message === 'string' ? f.message : `provider error (${String(f.code)})`,
    };
    const rest = { children: this.#children, over: f.over === true };
    if (entry !== null) this.answers.push({ ...rest, entry, failure });
    else if (failure !== null) this.answers.push({ ...rest, entry, failure });
    else return this.#bad('a result with neither an entry nor a code');
    this.#children = [];
    return entry === null ? null : this.#keep('', entry);
  }

  #keep(name: string, entry: SystemLstat): SystemError | null {
    this.#bytes += Buffer.byteLength(name) + Buffer.byteLength(entry.target ?? '');
    if (this.#bytes <= this.#maxBytes) return null;
    return new SystemError('EFBIG', `${this.#what}: output exceeded the ${this.#maxBytes}-byte fence`);
  }

  #bad(why: string): SystemError {
    return new SystemError('EUNKNOWN', `${this.#what}: unreadable answer — ${why}`);
  }
}

// Bytes that are not valid UTF-8 become U+FFFD, as they do in a command's
// output.
function decodeName(v: unknown): string | null {
  return typeof v === 'string' && isBase64(v) ? Buffer.from(v, 'base64').toString('utf8') : null;
}

const isCount = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;

// A wire entry, or null when cc will not believe it. `targetB64` is present
// exactly for a symlink.
function parseEntry(v: unknown): SystemLstat | null {
  if (typeof v !== 'object' || v === null) return null;
  const { mode, size, mtimeSec, mtimeNsec, targetB64 } = v as Record<string, unknown>;
  if (!isCount(mode) || !isCount(size) || !isCount(mtimeSec) || !isCount(mtimeNsec)) return null;
  const kind = kindFromMode(mode);
  if ((targetB64 !== undefined) !== (kind === 'symlink')) return null;
  const target = targetB64 === undefined ? null : decodeName(targetB64);
  if (kind === 'symlink' && target === null) return null;
  return { kind, size, mode: (mode & 0o7777) | typeBitsFor(kind), mtimeMs: msFromNanos(mtimeSec, mtimeNsec), target };
}

const isAbsence = (code: SystemErrorCode): boolean => code === 'ENOENT' || code === 'ENOTDIR';

const failed = (what: string, f: ListFailure): SystemError => new SystemError(f.code, `${what}: ${f.message}`);

export function toLstat(a: ListAnswer, what: string): SystemLstat | null {
  if (a.failure !== null) {
    if (isAbsence(a.failure.code)) return null;
    throw failed(what, a.failure);
  }
  if (a.entry?.target?.includes('\t')) {
    throw new SystemError('EUNKNOWN', `${what}: a symlink target containing a tab cannot be reported`);
  }
  return a.entry;
}

export function toReadDir(a: ListAnswer, what: string): SystemDirent[] {
  if (a.failure !== null) throw failed(what, a.failure);
  if (a.children.some((c) => /[\t\n]/.test(c.name) || /[\t\n]/.test(c.target ?? ''))) {
    throw new SystemError('EUNKNOWN', `${what}: a name or symlink target containing a tab or a newline cannot be listed`);
  }
  return a.children;
}

export function toReadDirs(answers: readonly ListAnswer[], reqs: readonly ReadDirsRequest[]): ReadDirsResult[] {
  return reqs.map((req, i) => toReadDirsResult(answers[i], req));
}

function toReadDirsResult(a: ListAnswer, { path, statOnly }: ReadDirsRequest): ReadDirsResult {
  if (a.entry === null) {
    if (!isAbsence(a.failure.code)) return { path, status: 'unreadable', code: a.failure.code };
    return statOnly ? { path, status: 'stat-only', stat: null } : { path, status: 'absent' };
  }
  if (statOnly) return { path, status: 'stat-only', stat: a.entry };
  if (a.entry.kind !== 'dir') return { path, status: 'notdir', self: a.entry };
  if (a.over) return { path, status: 'over-fence', self: a.entry };
  if (a.failure !== null) return { path, status: 'unreadable', code: a.failure.code };
  return { path, status: 'ok', self: a.entry, entries: a.children };
}
