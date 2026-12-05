// A stand-in embedding host for the Vitest suite: happy-dom loads no frame document, so the page's `window.parent` is
// replaced by a window that records what cc posts to it, and the host's messages are delivered as MessageEvents with an
// explicit source and origin. The real ancestorOrigins resolution and cross-origin delivery are measured only by
// web/e2e/embed-messages.spec.ts.
import { act } from '@testing-library/react';
import { vi } from 'vitest';
import { setFocus, setPageFocus } from '@shared/focus';
import { setPageEmbed } from '@/state/embed';
import { readPageFocus } from '@/app/focus';
import { readPageEmbed, startHostChannel } from '@/app/hostChannel';

export const HOST_ORIGIN = 'https://host.example';

export interface HostStub {
  /** Every post cc made to its parent, with the target origin it named. */
  posted: { msg: any; origin: unknown }[];
  /** The posts of one type. */
  of(type: string): any[];
  /** Delivers `data` as the host does (trusted, source = the parent, origin = the host's), unless overridden. */
  deliver(data: unknown, over?: { source?: unknown; origin?: string; trusted?: boolean }): void;
  stop(): void;
}

let live: HostStub | null = null;

/** Frames the page: `search` is its query string, `ancestorOrigin` what the browser reports for the parent (null: none). Starts the host channel. */
export function frameAs(search: string, { ancestorOrigin = HOST_ORIGIN }: { ancestorOrigin?: string | null } = {}): HostStub {
  history.replaceState(null, '', `/${search}`);
  const posted: HostStub['posted'] = [];
  const parent = { postMessage: (msg: unknown, origin?: unknown) => { posted.push({ msg, origin }); } };
  vi.stubGlobal('parent', parent);
  Object.defineProperty(location, 'ancestorOrigins', { value: ancestorOrigin === null ? undefined : [ancestorOrigin], configurable: true });
  readPageFocus();
  readPageEmbed();
  const stopChannel = startHostChannel();
  const stub: HostStub = {
    posted,
    of: (type) => posted.filter((p) => p.msg?.type === type).map((p) => p.msg),
    deliver(data, over = {}) {
      const event = new MessageEvent('message', { data, origin: over.origin ?? ancestorOrigin ?? HOST_ORIGIN, source: ('source' in over ? over.source : parent) as Window });
      // A message the browser delivers is trusted; a script's dispatchEvent is not (the default here is the browser's).
      Object.defineProperty(event, 'isTrusted', { value: over.trusted ?? true });
      act(() => { window.dispatchEvent(event); });
    },
    stop: stopChannel,
  };
  live = stub;
  return stub;
}

/** Ends the framing: stops the channel and clears the page's embed and focus state. Call from afterEach (after cleanup()). */
export function unframe(): void {
  live?.stop();
  live = null;
  setPageEmbed(null, false, []);
  setPageFocus(null);
  setFocus(null);
  Reflect.deleteProperty(location, 'ancestorOrigins');
  vi.unstubAllGlobals();
  history.replaceState(null, '', '/');
}
