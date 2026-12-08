// WHAT THIS SESSION KNOWS ABOUT THE REMOTE'S TREE, AND FOR HOW LONG — the K of
// the union's coherence model (docs/components/fuse.md → "Remote knowledge").
//
// One instance per `ControlServer`, i.e. per session. It holds two kinds of
// answer, each stamped with the session EPOCH and the time its request was
// ISSUED:
//
//   - a LISTING of a directory: every child's stat, which makes it
//     AUTHORITATIVE FOR EVERY CHILD OF THAT DIRECTORY, positive and negative —
//     a name the fresh listing lacks is absent without asking. That is the
//     generic negative-lookup rule: no file name is special.
//   - a single-path STAT, positive or negative, for a path whose parent cannot
//     be listed (not servable, or marked unlistable) and for answers cc learns
//     on its own write path.
//
// FRESH means: recorded under the CURRENT epoch, and issued less than
// `KNOWLEDGE_TTL_MS` ago. Nothing else revalidates an entry; what makes one
// stale early is an invalidation:
//
//   - `invalidateAll()` bumps the epoch. Every entry, and every answer still in
//     flight, is stale from that instant — an answer that arrives later was
//     ISSUED under the old epoch, so it is discarded rather than stored.
//   - `invalidatePaths(ps)` is PATH-SCOPED: each named path, everything under
//     it, its own listing and its PARENT's listing go stale, and nothing else.
//     An answer in flight across the invalidation that covers one of those
//     entries is discarded too, by the same issue-time rule.

import path from 'node:path';
import type { RemoteChild, RemoteStat } from './remoteSource.ts';

// THE BACKGROUND-STALENESS BOUND (T). A change cc did not make, or cannot name
// a path for, is visible to the worker's background views (the CLI's git
// indicator, its config watch) within this long. File tools do not wait on it.
export const KNOWLEDGE_TTL_MS = 5000;

// What a request carried when it was issued. An answer is stored only if
// nothing that covers it was invalidated after this point.
export interface KnowledgeTicket {
  readonly epoch: number;
  readonly seq: number;
  readonly at: number;
}

export type KnownStat = { hit: true; stat: RemoteStat | null } | { hit: false };

interface Stamp { epoch: number; at: number; seq: number }
interface ListingEntry extends Stamp { children: Map<string, RemoteStat> | null }
interface StatEntry extends Stamp { stat: RemoteStat | null }

// The path-scoped invalidations remembered for in-flight answers. A ticket
// older than the oldest one kept is treated as invalidated: dropping an answer
// costs one source call, keeping a stale one costs correctness.
export const INVALIDATION_LOG_MAX = 1024;

// A map past this size is swept of stale entries before the next insert, so a
// long session's knowledge is bounded by what it touched within one TTL.
export const SWEEP_AT = 4096;

const under = (p: string, root: string): boolean =>
  root === '/' ? p !== '/' : p.startsWith(`${root}/`);

export class RemoteKnowledge {
  readonly #now: () => number;
  readonly #ttlMs: number;
  #epoch = 0;
  #seq = 0;
  readonly #listings = new Map<string, ListingEntry>();
  readonly #stats = new Map<string, StatEntry>();
  readonly #unlistable = new Map<string, Stamp>();
  #log: Array<{ seq: number; path: string }> = [];
  // The highest seq ever dropped from `#log`: a ticket at or below it cannot be
  // checked against what was dropped.
  #logFloor = 0;

  constructor(opts: { now?: () => number; ttlMs?: number } = {}) {
    this.#now = opts.now ?? (() => performance.now());
    this.#ttlMs = opts.ttlMs ?? KNOWLEDGE_TTL_MS;
  }

  // Entries held, fresh or not — what the sweep bounds.
  get size(): number { return this.#listings.size + this.#stats.size; }

  // Taken BEFORE the request is issued. Its `seq` orders it against every
  // invalidation and every other request, so of two answers about one path the
  // one ISSUED later wins, whichever arrives first.
  begin(): KnowledgeTicket {
    return { epoch: this.#epoch, seq: ++this.#seq, at: this.#now() };
  }

  // `children === null` ⇒ the source has no listable directory at `dir`, so
  // every child of it is absent. It says nothing about `dir`'s own kind (a file
  // there lists as null too).
  recordListing(t: KnowledgeTicket, dir: string, children: readonly RemoteChild[] | null): void {
    if (!this.#admits(t, 'list', dir) || this.#newer(this.#listings.get(dir), t)) return;
    let kids: Map<string, RemoteStat> | null = null;
    if (children !== null) {
      kids = new Map();
      for (const { name, ...st } of children) kids.set(name, st);
    }
    this.#sweep(this.#listings);
    this.#listings.set(dir, { epoch: t.epoch, at: t.at, seq: t.seq, children: kids });
  }

  recordStat(t: KnowledgeTicket, p: string, stat: RemoteStat | null): void {
    if (!this.#admits(t, 'stat', p) || this.#newer(this.#stats.get(p), t)) return;
    this.#sweep(this.#stats);
    this.#stats.set(p, { epoch: t.epoch, at: t.at, seq: t.seq, stat });
  }

  // `dir` could not be listed (over the size fence, or the listing failed), so
  // its children are asked for one path at a time until this goes stale. A
  // listing of `dir` issued before this mark no longer describes it and is
  // dropped, so it cannot answer a child the directory has gained since.
  markUnlistable(t: KnowledgeTicket, dir: string): void {
    if (!this.#admits(t, 'list', dir)) return;
    this.#unlistable.set(dir, { epoch: t.epoch, at: t.at, seq: t.seq });
    const l = this.#listings.get(dir);
    if (l !== undefined && l.seq < t.seq) this.#listings.delete(dir);
  }

  unlistable(dir: string): boolean {
    const e = this.#unlistable.get(dir);
    return e !== undefined && this.#fresh(e);
  }

  // What K says about `p` itself: the latest-ISSUED fresh answer among its own
  // stat entry and its parent's listing.
  lookup(p: string): KnownStat {
    let best: { seq: number; stat: RemoteStat | null } | null = null;
    const own = this.#stats.get(p);
    if (own && this.#fresh(own)) best = { seq: own.seq, stat: own.stat };
    const parent = path.posix.dirname(p);
    if (parent !== p) {
      const l = this.#listings.get(parent);
      if (l && this.#fresh(l) && (best === null || l.seq > best.seq)) {
        best = { seq: l.seq, stat: l.children?.get(path.posix.basename(p)) ?? null };
      }
    }
    return best === null ? { hit: false } : { hit: true, stat: best.stat };
  }

  // A fresh listing of `dir`, `null` for a fresh "nothing listable there", or
  // `undefined` when K has no fresh listing of it.
  listing(dir: string): RemoteChild[] | null | undefined {
    const l = this.#listings.get(dir);
    if (!l || !this.#fresh(l)) return undefined;
    if (l.children === null) return null;
    return [...l.children].map(([name, st]) => ({ name, ...st }));
  }

  invalidateAll(): void {
    this.#epoch++;
    this.#listings.clear();
    this.#stats.clear();
    this.#unlistable.clear();
    this.#log = [];
    this.#logFloor = this.#seq;
  }

  invalidatePaths(ps: readonly string[]): void {
    for (const p of ps) {
      const seq = ++this.#seq;
      this.#log.push({ seq, path: p });
      for (const k of [...this.#stats.keys()]) if (covers(p, 'stat', k)) this.#stats.delete(k);
      for (const k of [...this.#listings.keys()]) if (covers(p, 'list', k)) this.#listings.delete(k);
      for (const k of [...this.#unlistable.keys()]) if (covers(p, 'list', k)) this.#unlistable.delete(k);
    }
    if (this.#log.length > INVALIDATION_LOG_MAX) {
      const drop = this.#log.length - INVALIDATION_LOG_MAX;
      this.#logFloor = this.#log[drop - 1].seq;
      this.#log = this.#log.slice(drop);
    }
  }

  #fresh(e: Stamp): boolean {
    return e.epoch === this.#epoch && this.#now() - e.at < this.#ttlMs;
  }

  // An answer issued under `t` may be stored only if no invalidation since then
  // covers it.
  #admits(t: KnowledgeTicket, kind: 'stat' | 'list', key: string): boolean {
    if (t.epoch !== this.#epoch) return false;
    if (t.seq < this.#logFloor) return false;
    for (let i = this.#log.length - 1; i >= 0 && this.#log[i].seq > t.seq; i--) {
      if (covers(this.#log[i].path, kind, key)) return false;
    }
    return true;
  }

  // An entry already holding an answer issued AFTER `t`: the late arrival is
  // the older knowledge and must not replace it.
  #newer(e: Stamp | undefined, t: KnowledgeTicket): boolean {
    return e !== undefined && e.epoch === t.epoch && e.seq > t.seq;
  }

  #sweep<E extends Stamp>(m: Map<string, E>): void {
    if (m.size < SWEEP_AT) return;
    for (const [k, e] of m) if (!this.#fresh(e)) m.delete(k);
  }
}

// What a path-scoped invalidation of `p` reaches: `p` and everything under it
// for both kinds, plus the listing of `p`'s parent — the one listing whose
// membership a change at `p` alters.
function covers(p: string, kind: 'stat' | 'list', key: string): boolean {
  if (key === p || under(key, p)) return true;
  return kind === 'list' && key === path.posix.dirname(p);
}
