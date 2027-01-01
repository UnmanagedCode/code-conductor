// What the forwarding tests share: a main cc whose servers are checked fast,
// and a server added to it and waited for.
import { bootServer, waitFor } from './helpers.mjs';
import { SERVER_TIMING } from '../src/servers/timing.ts';
import { addServer, listServers, removeServer, _resetServersCacheForTest } from '../src/servers/store.ts';

// Long enough that a loaded machine does not time a healthy fake out; a test
// about hanging waits for two of these.
export const FAST = { ...SERVER_TIMING, pollMs: 30, retryMs: 30, probeTimeoutMs: 500 };
/** No check but a server's first ever comes from a timer, so any other was asked for. */
export const NO_POLL = { ...SERVER_TIMING, pollMs: 3_600_000, retryMs: 3_600_000 };

export async function bootMain(opts = {}) {
  _resetServersCacheForTest();
  const main = await bootServer({ serverTiming: FAST, ...opts });
  const stateOf = (id) => main.serverMonitor.row(listServers().find(s => s.id === id)).status.state;
  return {
    ...main,
    inState: (id, state) => waitFor(() => stateOf(id) === state, { label: `${id} is ${state}` }),
    /** Adds a server and waits until its first check gave `state`; answers its id and its base on main. */
    async add(input, state = 'ok') {
      const { id } = await addServer({ name: 'Studio', letters: 'ST', color: 'teal', ...input });
      await waitFor(() => stateOf(id) === state, { label: `${id} is ${state}` });
      return { id, path: `/servers/${id}`, url: `${main.baseUrl}/servers/${id}` };
    },
    async removeAll() { for (const s of listServers()) await removeServer(s.id); },
  };
}
