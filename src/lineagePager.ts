// Lineage scroll-back for the web UI: page a session backward past the start of
// its current backing segment into every earlier segment of its lineage row.
//
// This module owns the CROSS-SEGMENT WALK and nothing else: every page comes
// from a single-segment pager of src/eventArchive.ts, which MCP reads through
// too. No cut, anchor, correlation, snap or stitch logic lives here; a change to
// how one segment pages belongs there, where MCP sees it too.
//
// The client keeps paging only while a page's `segment` is unchanged with a
// lower `nextBefore`, or is one it has not visited; otherwise scroll-back ends
// silently. So within a source the cursor must strictly decrease, and the walk
// may only move to a strictly older source. The cursor spaces and the marker
// placement: docs/protocol/rest-instances.md → Lineage scrollback.

import {
  pageInstanceEvents, loadStampedTranscript, pageStampedTranscript, segmentOfSeq, insertRingSeamDividers,
  type PagerSource, type Page,
} from './eventArchive.ts';
import { isOuterUserEcho } from './parser.ts';
import type { UiEvent, UiEventOf } from '../shared/uiEvent.ts';
import type { InstanceLike, RingSeam } from './instanceTypes.ts';
import { resolveToBackingId, type TranscriptPlacement } from './projects.ts';
import { chainFor, type LineageSegment } from './sessionLineage.ts';
import { httpError } from './httpError.ts';

// What the walk reads off an instance: the single-segment pager's source plus
// the session it belongs to. A live instance, a retired one's frozen copy
// (src/retiredPagers.ts) and a session with no instance at all
// (retiredLineageSource) all serve it.
export type LineageSource = PagerSource & Pick<InstanceLike, 'sessionId'>;

const NOT_AN_OLDER_SEGMENT = 'segment is not an older segment of this session';

export interface LineagePage {
  events: UiEvent[];
  hasMore: boolean;
  // The cursor for the next request: its space and its backward cursor there
  // (null = that space's newest page).
  segment: string | null;
  nextBefore: number | null;
  // The segment the page's first seq'd event came from.
  pageSegment: string | null;
  currentSegmentId: string | null;
}

export interface LineageStep {
  id: string;
  dropped: boolean;
  // Markers rendered directly below this step's content, top → bottom.
  markersBelow: Array<'seam' | 'gap'>;
}

// Which older segments a walk from `fromId` serves, newest first, and where the
// markers go (docs/protocol/rest-instances.md → Lineage scrollback). `chain` is
// the FULL chain, tombstones included (chainFor, src/sessionLineage.ts): a
// prune's original is its IMMEDIATE predecessor there, tombstoned or not, and
// is never read because the prune's copy holds its content.
export function lineageSteps(chain: LineageSegment[], fromId: string): { steps: LineageStep[]; top: Array<'gap'> } {
  const h = chain.findIndex(s => s.id === fromId);
  if (h === -1) return { steps: [], top: [] };
  const steps: LineageStep[] = [];
  let run = false; // does the current skipped run contain a tombstone?
  for (let i = h - 1; i >= 0; i--) {
    if (chain[i + 1].reason === 'prune') { run ||= !!chain[i].dropped; continue; }
    steps.push({ id: chain[i].id, dropped: !!chain[i].dropped, markersBelow: ['seam', ...(run ? ['gap' as const] : [])] });
    run = false;
  }
  const top: Array<'gap'> = (run || chain[0].reason !== 'initial') ? ['gap'] : [];
  return { steps, top };
}

// Everything one request reads off the instance, captured in one synchronous tick.
export interface RingCapture {
  ring: Array<UiEvent & { _seq: number }>;
  tb: number;
  seams: readonly RingSeam[];
  echoCount: number;
  place: TranscriptPlacement;
}

// The instance as it stood just before rotation k+1, minus what the ring has
// since evicted, so pageInstanceEvents pages segment k's file cut at the ring
// head exactly as it did while k was current.
//
// The seams carry no echo ordinal, on purpose, so `_userEchoCount` is read off
// the first outer user_echo at or after seam k+1, else the live counter. That
// is exact while Instance._emitUi is the sole stamper of `userIndex`,
// EventLog.push declines no echo kind, and the ring holds every seq from its
// head with seam k+1 above the head. The count is load-bearing only for k = 0
// (docs/components/sessions.md → `src/lineagePager.ts`).
export function segmentRingView(snap: RingCapture, k: number): PagerSource {
  const start = snap.seams[k].startSeq;
  const end = snap.seams[k + 1].startSeq;
  const ring = snap.ring.filter(e => e._seq >= start && e._seq < end);
  const atSeam = snap.ring.find((e): e is UiEventOf<'user_echo'> & { _seq: number } => e._seq >= end && isOuterUserEcho(e));
  const echoCount = typeof atSeam?.userIndex === 'number' ? atSeam.userIndex : snap.echoCount;
  return {
    ringSnapshot: () => ring.slice(),
    ring: { trimmedBefore: snap.tb, nextSeq: end, seams: snap.seams.slice(0, k + 1) },
    backingSessionId: snap.seams[k].segmentId,
    transcriptPlace: snap.place,
    _userEchoCount: echoCount,
  };
}

type Source = { kind: 'live' } | { kind: 'view' } | { kind: 'disk'; j: number };

const GAP: UiEvent = { kind: 'history_gap' };

// One page of `inst`'s lineage history. Throws 400 for a `segment` the walk
// would never hand out (see NOT_AN_OLDER_SEGMENT).
export async function pageLineageEvents(inst: LineageSource, q: {
  segment?: string | null; before?: number | null; limit?: number;
}): Promise<LineagePage> {
  // Awaited first: it goes through loadLineage's read barrier behind any kicked
  // rotation write. Everything after it is captured in one tick with the first
  // pager call's own ring read.
  const chain = await chainFor(inst.sessionId ?? '');
  const snap: RingCapture = {
    ring: inst.ringSnapshot(), tb: inst.ring.trimmedBefore, seams: [...inst.ring.seams],
    echoCount: inst._userEchoCount, place: inst.transcriptPlace,
  };
  const current = snap.seams.at(-1)?.segmentId ?? inst.backingSessionId ?? null;
  // The segment owning the ring head. An empty ring has tb === nextSeq, which
  // the last seam owns, so H is then current.
  const H = snap.seams.length ? segmentOfSeq(snap.seams, snap.tb) : inst.backingSessionId;
  const viewable = H != null && H !== current && snap.tb > 0;
  const { steps, top } = lineageSteps(chain, H ?? '');

  let source: Source;
  if (q.segment == null) source = { kind: 'live' };
  else if (viewable && q.segment === H) source = { kind: 'view' };
  else {
    const j = steps.findIndex(s => s.id === q.segment);
    if (j === -1) throw httpError(400, NOT_AN_OLDER_SEGMENT);
    source = { kind: 'disk', j };
  }
  const spaceOf = (s: Source): string | null => (s.kind === 'live' ? null : s.kind === 'view' ? H : steps[s.j].id);
  const markers = (step: LineageStep, label: string | null): UiEvent[] =>
    step.markersBelow.map(m => (m === 'seam' ? { kind: 'segment_seam', segmentId: label } : { ...GAP }));
  // What follows a source's terminal page: the next source and its cursor, and
  // the markers that go at the top of that terminal page.
  const continuation = (s: Source): { next: Source | null; before: number | null; prefix: UiEvent[] } => {
    if (s.kind === 'live' && viewable) return { next: { kind: 'view' }, before: snap.tb, prefix: [] };
    const j = s.kind === 'disk' ? s.j + 1 : 0;
    const label = s.kind === 'disk' ? steps[s.j].id : H;
    if (j < steps.length) return { next: { kind: 'disk', j }, before: null, prefix: markers(steps[j], label) };
    return { next: null, before: null, prefix: top.map(() => ({ ...GAP })) };
  };

  let before = q.before ?? null;
  // Bounded: each pass moves to a strictly older source.
  for (let pass = 0; pass <= steps.length + 2; pass++) {
    const { page, pageSegment } = await serve(source, before);
    if (page.hasMore) {
      return { events: page.events, hasMore: true, segment: spaceOf(source), nextBefore: page.nextBefore, pageSegment, currentSegmentId: current };
    }
    const cont = continuation(source);
    const events = cont.prefix.concat(page.events);
    if (!cont.next) {
      return { events, hasMore: false, segment: spaceOf(source), nextBefore: page.nextBefore, pageSegment, currentSegmentId: current };
    }
    if (events.length) {
      return { events, hasMore: true, segment: spaceOf(cont.next), nextBefore: cont.before, pageSegment, currentSegmentId: current };
    }
    // Nothing to show from this source: serve the next one in this request.
    source = cont.next;
    before = source.kind === 'view' ? Math.min(before ?? snap.tb, snap.tb) : cont.before;
  }
  throw new Error('pageLineageEvents: the walk did not terminate');

  async function serve(s: Source, cursor: number | null): Promise<{ page: Page; pageSegment: string | null }> {
    const limit = q.limit;
    // The lineage layer re-derives the core's floor semantics: the floor marker
    // stands for earlier-segment content, which this layer either serves (the
    // view, an older step) or marks itself (a `top` gap).
    if (s.kind === 'live') {
      const page = await pageInstanceEvents(inst, { before: cursor, limit, markFloor: !(viewable || steps.length || top.length) });
      const first = page.events.find(e => typeof e._seq === 'number');
      const pageSegment = first == null ? null
        : (first._seq as number) < page.trimmedBefore ? current : segmentOfSeq(snap.seams, first._seq as number);
      return { page: { ...page, events: insertRingSeamDividers(page.events, snap.seams, page.trimmedBefore) }, pageSegment };
    }
    if (s.kind === 'view') {
      const k = snap.seams.findLastIndex(m => m.startSeq <= snap.tb);
      const page = await pageInstanceEvents(segmentRingView(snap, k), {
        before: Math.min(cursor ?? snap.tb, snap.tb), limit, markFloor: !(steps.length || top.length),
      });
      return { page, pageSegment: H };
    }
    const step = steps[s.j];
    const flat = step.dropped ? null : await loadStampedTranscript({ place: snap.place, sessionId: step.id });
    const page: Page = flat
      ? pageStampedTranscript(flat, { before: cursor, limit })
      : { events: [{ ...GAP }], hasMore: false, nextBefore: 0, trimmedBefore: 0, lastSeq: -1 };
    return { page, pageSegment: step.id };
  }
}

// A session with no instance, as a LineageSource: its current segment's
// transcript at `place` stands in for the ring (seq = archive index, nothing
// trimmed, one seam at 0), so pageLineageEvents serves it with the same page
// shape and the same walk into older segments. Its seqs are archive indices,
// not the ring seqs a live pane held — a view paging it starts from nothing.
// A missing current file is an empty ring; the walk still reaches older ones.
export async function retiredLineageSource(publicId: string, place: TranscriptPlacement): Promise<LineageSource> {
  const current = await resolveToBackingId(publicId);
  const flat = (current ? await loadStampedTranscript({ place, sessionId: current }) : null) ?? [];
  return {
    sessionId: publicId,
    backingSessionId: current,
    transcriptPlace: place,
    _userEchoCount: flat.filter(e => isOuterUserEcho(e)).length,
    ring: { trimmedBefore: 0, nextSeq: flat.length, seams: current ? [{ segmentId: current, startSeq: 0 }] : [] },
    ringSnapshot: () => flat.slice(),
  };
}
