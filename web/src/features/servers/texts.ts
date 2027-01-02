// The words for a cc and its state on its icon, and for what stands in for a page
// that cannot show. `portal` is the name of the cc that shows the others.
import type { ServerRow, ServerState } from '@shared/wireRows';
import type { PaneState } from './frames';

const STATE_WORDS: Record<Exclude<ServerState, 'ok' | 'self'>, string> = {
  checking: 'connecting', unreachable: 'offline', login_refused: 'login refused', not_cc: 'not a cc', outdated: 'too old',
};
const stateWords = (state: ServerState, portal: string): string => (state === 'ok' ? '' : state === 'self' ? `leads back to ${portal}` : STATE_WORDS[state]);

/** An icon's name: the cc, how many of its sessions wait on the user, and its state when it is not simply up. */
export function iconLabel(portal: string, { name, waiting, state = 'ok' }: { name: string; waiting: number | null; state?: ServerState }): string {
  return [name, waiting ? `${waiting} waiting` : '', stateWords(state, portal)].filter(Boolean).join(', ');
}

export type PaneText = { title: string; text?: string; retry?: boolean; edit?: boolean; again?: boolean };

const cause = (detail: string | null) => (detail ? ` (${detail})` : '');

/** What the content area says while `server`'s page cannot show, and what the user can do there. `slow`: its page is taking long to open. A server that dials in has no address to name or edit. */
export function paneText(portal: string, { name, url, hasLogin, status: { detail } }: ServerRow, state: PaneState, slow = false): PaneText {
  const where = url ?? name;
  const edit = url !== null;
  switch (state) {
    case 'checking': return { title: `Connecting to ${name}…` };
    case 'opening': return { title: `Opening ${name}…`, ...(slow ? { text: 'This takes longer than usual.', again: true } : {}) };
    case 'unreachable': return {
      title: `${name} is offline`, retry: true,
      text: url === null ? `${name} is not connected to ${portal}. It opens by itself once it connects. To see why it does not, open cc on ${name} itself and look in Settings → Servers.` : `${portal} cannot reach ${url}${cause(detail)}. It opens by itself once it answers.`,
    };
    case 'login_refused': return hasLogin
      ? { title: `${name} refused the login`, text: `${where} does not accept the stored user name and password.`, retry: true, edit }
      : { title: `${name} asks for a login`, text: `${where} wants a user name and password, and none is stored.`, edit };
    case 'not_cc': return { title: `${name} is not a cc`, text: `Something answers at ${where}, but it is not a cc${cause(detail)}.`, retry: true, edit };
    case 'outdated': return { title: `${name} is too old to show here`, text: `Update ${name}. If it was just updated, it may still be building its interface. It opens by itself when it is ready.`, retry: true };
    case 'self': return { title: `${name} leads back to ${portal}`, text: url === null ? 'Remove this server.' : `${url} is the address of ${portal}. Change the address, or remove this server.`, edit };
  }
}
