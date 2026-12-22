// One JSON file cc owns, read and changed without losing what it holds.
//
// `read()` is synchronous and never throws. `mutate()` runs one at a time on an
// in-process promise chain (one server per projects root, so no cross-process
// lock), each write atomic. A `cached` document is read once per path; an
// uncached one is read from disk every time, so hand edits are picked up.
//
// A damaged file (bad JSON, empty, or not this kind of document) reads as
// empty, and is moved aside to `<file>.corrupt-<ms>` (never deleted) at the
// moment cc stops looking at it: on load for a cached document, and only when a
// changed document is about to replace it for an uncached one; if that write
// fails, it is put back under its own name. A file that
// cannot be read, or moved aside, reads as empty and refuses every save with
// STORE_UNREADABLE; that state is never cached.
//
// DEADLOCK RULE: never await a mutate() of the same document from inside
// `change`. `change` is synchronous, so slow work cannot stall the queue; a
// read() inside it answers the stored document from before the change.

import { readFileSync, renameSync, linkSync, copyFileSync, unlinkSync, constants, promises as fs } from 'node:fs';
import { writeFileAtomic } from './systems/localSystem.ts';
import { httpError } from './httpError.ts';
import { errCode, errMsg } from '../shared/basics.ts';

export interface JsonDocument<T> {
  // A cached document is the shared value: read-only for callers.
  read(): T;
  // A throw from `change` is the refusal: nothing is written or moved.
  mutate<R>(change: (draft: T) => R): Promise<{ result: R; changed: boolean }>;
  _resetForTest(): void;
}

interface JsonDocumentOptions<T> {
  file: () => string;
  empty: () => T;
  // null = not this kind of document.
  parse: (raw: unknown) => T | null;
  // The file's text; null = the file should not exist.
  serialize: (doc: T) => string | null;
  cached: boolean;
}

type Loaded<T> =
  | { state: 'ok' | 'damaged'; doc: T }
  | { state: 'unreadable'; doc: T; reason: string };

export function jsonDocument<T>({ file: fileOf, empty, parse, serialize, cached }: JsonDocumentOptions<T>): JsonDocument<T> {
  let cache: { file: string; doc: T } | null = null;
  // The last warning given, so a failure that repeats on every read says so
  // once; a readable or absent file ends the streak.
  let warned: string | null = null;
  let chain: Promise<unknown> = Promise.resolve();

  function warnOnce(message: string): void {
    if (message === warned) return;
    warned = message;
    console.warn(message);
  }

  function loaded(file: string, doc: T): Loaded<T> {
    if (cached) cache = { file, doc };
    return { state: 'ok', doc };
  }

  function unreadable(file: string, e: unknown): Loaded<T> {
    const reason = errMsg(e);
    warnOnce(`store: ${file} cannot be read (${reason}); using defaults`);
    return { state: 'unreadable', doc: empty(), reason };
  }

  function moveAside(file: string): string {
    const aside = `${file}.corrupt-${Date.now()}`;
    renameSync(file, aside);
    console.warn(`store: ${file} is not a valid document; moved it to ${aside} and used defaults`);
    return aside;
  }

  // Undoes moveAside when the write that was to replace the file failed. Neither
  // way of restoring overwrites: a file that has appeared at `file` stays.
  function putBack(file: string, aside: string): void {
    try {
      try { linkSync(aside, file); }
      catch (e) {
        if (errCode(e) === 'EEXIST') throw e;
        // Where hard links are unavailable.
        copyFileSync(aside, file, constants.COPYFILE_EXCL);
      }
      unlinkSync(aside);
    } catch (e) {
      console.warn(`store: saving ${file} failed and it could not be put back (${errMsg(e)}); the damaged file is at ${aside}`);
      return;
    }
    warned = null;
    console.warn(`store: saving ${file} failed; put the damaged file back under that name`);
  }

  function load(file: string): Loaded<T> {
    if (cache && cache.file === file) return { state: 'ok', doc: cache.doc };
    let text: string;
    try { text = readFileSync(file, 'utf8'); }
    catch (e) {
      if (errCode(e) !== 'ENOENT') return unreadable(file, e);
      warned = null;
      return loaded(file, empty());
    }
    let doc: T | null = null;
    try { doc = parse(JSON.parse(text)); } catch { /* damaged */ }
    if (doc !== null) {
      warned = null;
      return loaded(file, doc);
    }
    if (!cached) {
      warnOnce(`store: ${file} is not a valid document; left it there and using defaults`);
      return { state: 'damaged', doc: empty() };
    }
    try { moveAside(file); }
    catch (e) { return unreadable(file, e); }
    return loaded(file, empty());
  }

  const refusal = (file: string, reason: string) =>
    httpError(503, `${file} cannot be read (${reason}); nothing was saved`, { code: 'STORE_UNREADABLE' });

  function mutate<R>(change: (draft: T) => R): Promise<{ result: R; changed: boolean }> {
    const run = chain.then(async () => {
      const file = fileOf();
      const current = load(file);
      if (current.state === 'unreadable') throw refusal(file, current.reason);
      const before = serialize(current.doc);
      const draft = structuredClone(current.doc);
      const result = change(draft);
      const after = serialize(draft);
      if (after === before) return { result, changed: false };
      // No await between the load above and this rename: what is moved aside is
      // what was read.
      let aside: string | null = null;
      if (current.state === 'damaged') {
        try { aside = moveAside(file); }
        catch (e) { throw refusal(file, errMsg(e)); }
      }
      try {
        if (after === null) {
          await fs.unlink(file).catch((e) => { if (errCode(e) !== 'ENOENT') throw e; });
        } else {
          await writeFileAtomic(file, after);
        }
      } catch (e) {
        if (aside !== null) putBack(file, aside);
        throw e;
      }
      if (cached) cache = { file, doc: draft };
      return { result, changed: true };
    });
    chain = run.catch(() => {});
    return run;
  }

  return {
    read: () => load(fileOf()).doc,
    mutate,
    _resetForTest: () => { cache = null; warned = null; },
  };
}
