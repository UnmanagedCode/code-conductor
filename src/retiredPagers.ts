// What an instance's event pager reads, kept after the instance has left the
// manager, so a web pane that was watching it keeps paging scroll-back by
// instance id, in the cursor space it already holds. It cannot switch to a
// disk-numbered source mid-scroll: ring `_seq`s include stream-only events and
// so do not match a transcript's archive stamping (src/eventArchive.ts
// stampArchiveEvents).
//
// A frozen copy: older history is still read from the session's jsonl at the
// copied place. In memory only, and bounded by RETIRED_PAGER_CAP
// (docs/components/sessions.md → src/retiredPagers.ts).

import type { LineageSource } from './lineagePager.ts';
import type { InstanceLike } from './instanceTypes.ts';

export const RETIRED_PAGER_CAP = 16;

export type RetiredPager = LineageSource & { readonly id: string };

type Capturable = Pick<InstanceLike,
  'id' | 'sessionId' | 'backingSessionId' | 'transcriptPlace' | '_userEchoCount' | 'ring' | 'ringSnapshot'>;

export class RetiredPagers {
  #byId = new Map<string, RetiredPager>();

  // Insertion order is age: a recapture moves the entry to the newest end.
  capture(inst: Capturable): void {
    const ring = inst.ringSnapshot();
    const frozen: RetiredPager = {
      id: inst.id,
      sessionId: inst.sessionId,
      backingSessionId: inst.backingSessionId,
      transcriptPlace: inst.transcriptPlace,
      _userEchoCount: inst._userEchoCount,
      ring: { trimmedBefore: inst.ring.trimmedBefore, nextSeq: inst.ring.nextSeq, seams: [...inst.ring.seams] },
      ringSnapshot: () => ring.slice(),
    };
    this.#byId.delete(inst.id);
    this.#byId.set(inst.id, frozen);
    while (this.#byId.size > RETIRED_PAGER_CAP) {
      this.#byId.delete(this.#byId.keys().next().value as string);
    }
  }

  get(instanceId: string): RetiredPager | undefined {
    return this.#byId.get(instanceId);
  }
}
