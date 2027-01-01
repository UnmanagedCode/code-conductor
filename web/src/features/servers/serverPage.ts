// The page's side when this cc is a server in another cc's page (`?view=server`):
// its place is reported to the host, which alone writes browser history, and the
// host says whether the page is shown and what bar its phone menu draws.
import { browserPlace, emitPlace, samePlaceState, setPlaceBackend, type PlaceBackend } from '@shared/place';
import { createStore } from '@/state/createStore';
import { serverPage } from '@/state/embed';
import { ccPageStore } from '@/state/ccPage';
import { syncRoute } from '@/state/route';
import { onHostMessage, postToHost } from '@/app/hostChannel';
import { closeForSwitch, openAtOnce } from '@/app/ui';
import { placeFields, placeState, type ServerBarModel } from '@shared/serverMessages';

/** What the host said last; `portal`, its name, is null while it gave none. */
export const serverPageStore = createStore<{ bar: ServerBarModel | null; portal: string | null }>({ bar: null, portal: null });

/** The page's own URL and entry state are kept right with replace alone, so a reload restores its place. */
const frameBackend: PlaceBackend = {
  hash: browserPlace.hash,
  state: browserPlace.state,
  replace(hash, state) {
    const was = { hash: browserPlace.hash(), state: browserPlace.state() };
    browserPlace.replace(hash, state);
    if (browserPlace.hash() === was.hash && samePlaceState(state, was.state)) return;
    postToHost('serverMoved', { ...placeFields(browserPlace.hash(), state), push: false });
  },
  push(hash, state) {
    browserPlace.replace(hash, state);
    postToHost('serverMoved', { ...placeFields(browserPlace.hash(), state), push: true });
  },
  back: () => { postToHost('serverBack', {}); },
};

/** On a server page: hidden until the host says otherwise, with its place kept by the host. Before the first render. Returns the stop. */
export function startServerPage(): () => void {
  if (!serverPage()) return () => {};
  ccPageStore.set({ shown: false, name: null });
  setPlaceBackend(frameBackend);
  const offs = [
    onHostMessage('serverPlace', (to) => {
      const moved = to.hash !== browserPlace.hash();
      browserPlace.replace(to.hash, placeState(to));
      // An entry that only changed what it remembers is no move: nothing re-selects.
      if (moved) emitPlace('popstate');
      else syncRoute();
    }),
    onHostMessage('serverView', ({ shown, name, portal, menu, bar }) => {
      serverPageStore.set({ bar, portal });
      const was = ccPageStore.get();
      if (was.shown !== shown || was.name !== name) ccPageStore.set({ shown, name });
      if (!shown) closeForSwitch();
      else if (menu) openAtOnce();
    }),
  ];
  return () => {
    for (const off of offs) off();
    setPlaceBackend(null);
    ccPageStore.set({ shown: true, name: null });
    serverPageStore.set({ bar: null, portal: null });
  };
}

/** Tells the host this page listens and where it is; after the host channel started. */
export function announceServerPage(): void {
  if (serverPage()) postToHost('serverReady', { hash: browserPlace.hash() });
}
