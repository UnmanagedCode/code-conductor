// The last known git facts of each project, in front of the measurements of
// `GET /api/projects`: which reads are answered with them at once, which wait
// for a new measurement, and when a measurement that lands is worth telling the
// clients about. Contract: docs/components/project-list.md.

import { isDeepStrictEqual } from 'node:util';
import {
  measureProjectFacts, missedReason, probeDeadlineMs, unreachableFacts, within,
  type Measurable, type Measurement, type ProjectFacts,
} from './projectFacts.ts';

// How long a measurement answers reads without a new one, counted from its end.
const PRODUCTION_TTL_MS = 2000;

// What one read is answered with. `notRefreshed` is why `facts` are older than
// the last attempt to measure them, or null.
export interface FactsView { facts: ProjectFacts; notRefreshed: string | null }

type Measure = (p: Measurable, opts: { signal: AbortSignal }) => Promise<Measurement>;

interface CacheOptions {
  measure: Measure;
  // 0 makes every read wait for a measurement; concurrent reads still share one.
  ttlMs: number;
  // How long a read waits at most, and an attempt runs before it counts as missed.
  boundMs: () => number;
  // An answer already given no longer matches what is known.
  onOutdated: () => void;
}

interface Attempt {
  ctl: AbortController;
  // The distinct answers given while it ran, which its result may outdate.
  // Reads from one attempt can differ: before and after it counts as missed.
  views: FactsView[];
  // Resolved when it landed, counted as missed, or was dropped.
  settled: Promise<void>;
  settle: () => void;
  timer: NodeJS.Timeout;
}

interface Entry {
  // Where the project was when `facts` were measured.
  placement: string;
  facts: ProjectFacts | null;
  // Why the last attempt established nothing, or null when it did.
  missed: string | null;
  endedAt: number;
  // Nothing known may answer a read: it waits for an attempt to end.
  required: boolean;
  attempt: Attempt | null;
}

export interface FactsCache {
  // The moment to pass to `read`: taken before `p` is read from its record.
  asOf(): number;
  read(p: Measurable, asOf?: number): Promise<FactsView>;
  invalidate(name: string): void;
  forget(name: string): void;
  clear(): void;
}

// What a client can tell apart: a reason counts by its presence, not its
// wording, and a worktree measured as unknown reads like an unmeasured one.
function visible({ facts, notRefreshed }: FactsView): unknown {
  const { selection } = facts;
  return {
    notRefreshed: notRefreshed !== null,
    unreachable: facts.systemUnreachable !== null,
    refused: facts.gitRefusal !== null,
    isGitRepo: facts.isGitRepo,
    unbornHead: facts.unbornHead,
    mergeStatus: facts.mergeStatus,
    selection: selection && 'error' in selection ? 'unreadable' : selection,
    worktrees: new Map([...facts.worktrees].filter(([, m]) => m === null || m.ahead !== null || m.behind !== null)),
  };
}

const sameView = (a: FactsView, b: FactsView): boolean => isDeepStrictEqual(visible(a), visible(b));

export function createFactsCache({ measure, ttlMs, boundMs, onOutdated }: CacheOptions): FactsCache {
  // One per project name. Facts measured in one place say nothing about another,
  // so a project read somewhere else starts a new entry. The replaced one still
  // answers the reads already waiting on it, and nothing else.
  const entries = new Map<string, Entry>();
  // Registration changes counted, and the count at each project's last one.
  let registrations = 0;
  const registeredAt = new Map<string, number>();

  // A `p` read from its record before its registration last changed may name a
  // place the project has left, so it gets an entry that is never stored.
  function entryOf(p: Measurable, asOf: number): Entry {
    const placement = JSON.stringify([p.system, p.remoteId, p.path]);
    const stored = entries.get(p.name);
    const outdated = asOf < (registeredAt.get(p.name) ?? 0);
    if (!outdated && stored?.placement === placement) return stored;
    const e: Entry = { placement, facts: null, missed: null, endedAt: 0, required: true, attempt: null };
    if (!outdated) entries.set(p.name, e);
    return e;
  }

  // The answer `e` gives when its last attempt was `missed` for that reason.
  function viewOf(e: Entry, missed: string | null): FactsView {
    if (e.facts) return { facts: e.facts, notRefreshed: missed };
    return { facts: unreachableFacts(missed ?? 'nothing was measured'), notRefreshed: null };
  }

  // Answer a read, remembering the answer for the attempt that may outdate it.
  function serve(e: Entry, missed = e.missed): FactsView {
    const view = viewOf(e, missed);
    const views = e.attempt?.views;
    if (views && !views.some(v => sameView(v, view))) views.push(view);
    return view;
  }

  function start(e: Entry, p: Measurable): Attempt {
    const { promise: settled, resolve: settle } = Promise.withResolvers<void>();
    // What is known changed: say so once if any answer given meanwhile is wrong
    // now. The read that causes comes back for the new one.
    const update = (known: Partial<Entry>): void => {
      Object.assign(e, known, { required: false });
      const now = viewOf(e, e.missed);
      const outdated = a.views.some(v => !sameView(v, now));
      if (outdated) a.views = [];
      settle();
      if (outdated && entries.get(p.name) === e) onOutdated();
    };
    const a: Attempt = {
      ctl: new AbortController(), views: [], settled, settle,
      // The measurement runs on past this and still lands.
      timer: setTimeout(() => update({ missed: missedReason(p) }), boundMs()),
    };
    e.attempt = a;
    void measure(p, { signal: a.ctl.signal }).then((m) => {
      if (e.attempt !== a) return; // dropped
      clearTimeout(a.timer);
      e.attempt = null;
      e.endedAt = Date.now();
      update('missed' in m ? { missed: m.missed } : { facts: m.facts, missed: null });
    });
    return a;
  }

  function drop(e: Entry | undefined): void {
    if (!e) return;
    const a = e.attempt;
    e.required = true;
    e.attempt = null;
    if (!a) return;
    clearTimeout(a.timer);
    a.ctl.abort();
    a.settle();
  }

  return {
    asOf: () => registrations,

    async read(p, asOf = registrations) {
      const e = entryOf(p, asOf);
      if (!e.required && ttlMs > 0) {
        if (!e.attempt && Date.now() - e.endedAt >= ttlMs) start(e, p);
        return serve(e);
      }
      // An invalidation settles the attempt and leaves `required` set, so the
      // wait goes on with the next attempt, within the same bound.
      const until = Date.now() + boundMs();
      do {
        const late = await within((e.attempt ?? start(e, p)).settled.then(() => false), until - Date.now(), () => true);
        if (late && e.required) return serve(e, missedReason(p));
      } while (e.required);
      return serve(e);
    },

    // The project changed: the next read waits for a measurement that starts
    // from here, and one already running is given up and never lands.
    invalidate(name) {
      drop(entries.get(name));
    },

    // The registration was written or removed: the name may stand for another
    // project now, so not even a missed deadline is answered with earlier facts.
    forget(name) {
      registeredAt.set(name, ++registrations);
      const e = entries.get(name);
      if (!e) return;
      drop(e);
      Object.assign(e, { facts: null, missed: null }); // for the reads waiting on it
      entries.delete(name);
    },

    clear() {
      for (const e of entries.values()) drop(e);
      entries.clear();
    },
  };
}

// ---- the server's one cache ----

const listeners: Array<() => void> = [];

const production = (ttlMs: number, measure: Measure): FactsCache => createFactsCache({
  measure, ttlMs, boundMs: probeDeadlineMs, onOutdated: () => { for (const fn of listeners) fn(); },
});

let cache = production(PRODUCTION_TTL_MS, measureProjectFacts);

/** The moment a listing starts, taken before it reads the project records. */
export const factsAsOf = (): number => cache.asOf();

/** `p`'s facts, for a listing begun at `asOf`; left out, `p` counts as read just now. */
export const readProjectFacts = (p: Measurable, asOf?: number): Promise<FactsView> => cache.read(p, asOf);

export const invalidate = (name: string): void => cache.invalidate(name);

export const forget = (name: string): void => cache.forget(name);

/** Calls `fn` whenever a measurement landed that outdates an answer already given. */
export function onFactsOutdated(fn: () => void): void {
  listeners.push(fn);
}

/** Forgets everything. The default lifetime makes every read wait for live data. */
export function _resetForTest(ttlMs = 0, measure: Measure = measureProjectFacts): void {
  cache.clear();
  cache = production(ttlMs, measure);
}
