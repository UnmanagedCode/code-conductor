// A host page's servers for the Vitest suite: list rows, and a stand-in for each
// framed page, since happy-dom loads no iframe document. Real frames, focus and
// joint history are measured by web/e2e/server-bar.spec.ts.
import { act } from '@testing-library/react';
import type { ServerRow, ServerState } from '@shared/wireRows';
import { serversStore } from '../store';

export const A = 's_aaaaaaaa';
export const B = 's_bbbbbbbb';
/** This cc's own name in every list `setServers` brings. */
export const OWN = 'Workbench';

export function row(id: string, over: Partial<Omit<ServerRow, 'status'>> & { state?: ServerState; waiting?: number | null; detail?: string | null } = {}): ServerRow {
  const { state = 'ok', waiting = 0, detail = null, ...rest } = over;
  return { id, name: `cc ${id.slice(2, 3).toUpperCase()}`, letters: id.slice(2, 4), color: 'teal', url: `http://${id}.example`, hasLogin: false, status: { state, waiting, detail }, ...rest };
}

/** The list as an answer brings it, with this cc's own name. */
export const setServers = (...servers: ServerRow[]): void => { act(() => { serversStore.set({ name: OWN, servers, loaded: true }); }); };
/** Another browser gave this cc a name. */
export const renameOwn = (name: string): void => { act(() => { serversStore.set({ name }); }); };

export const frameOf = (id: string): HTMLIFrameElement | null => document.querySelector(`[data-server-frame="${id}"]`);

export interface StandIn {
  /** Every message the host posted to it, without the envelope's `cc`, and the origin it named. */
  posted: any[];
  origins: unknown[];
  of(type: string): any[];
  /** Delivers `msg` as that page does (trusted, from its own window and origin), unless overridden. */
  send(msg: Record<string, unknown>, over?: { source?: unknown; origin?: string; trusted?: boolean; cc?: unknown }): void;
  /** The frame loads a document; `ready: false` is one that says nothing, as the proxy's refusal page. */
  load(opts?: { ready?: boolean; hash?: string }): void;
}

/** Puts a page behind an iframe the host mounted. It says nothing until `load`. */
export function standIn(el: HTMLIFrameElement | null): StandIn {
  if (!el) throw new Error('fixture check: no frame to stand in for');
  const posted: any[] = [];
  const origins: unknown[] = [];
  const window_ = { postMessage: ({ cc, ...msg }: any, origin: unknown) => { if (cc !== 1) throw new Error('not a cc:1 envelope'); posted.push(msg); origins.push(origin); }, focus() {} };
  let doc = {};
  Object.defineProperty(el, 'contentWindow', { value: window_, configurable: true });
  Object.defineProperty(el, 'contentDocument', { get: () => doc, configurable: true });
  const page: StandIn = {
    posted, origins,
    of: (type) => posted.filter((m) => m.type === type),
    send(msg, over = {}) {
      const event = new MessageEvent('message', { data: { cc: 'cc' in over ? over.cc : 1, ...msg }, origin: over.origin ?? location.origin, source: ('source' in over ? over.source : window_) as Window });
      Object.defineProperty(event, 'isTrusted', { value: over.trusted ?? true });
      act(() => { window.dispatchEvent(event); });
    },
    load({ ready = true, hash = new URL(el.src, location.href).hash } = {}) {
      doc = {};
      if (ready) page.send({ type: 'serverReady', hash });
      act(() => { el.dispatchEvent(new Event('load')); });
    },
  };
  return page;
}
