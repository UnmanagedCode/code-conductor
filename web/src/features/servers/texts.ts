// The words for this cc among others, for a server's state on its icon, and for
// what stands in for a page that cannot show.
import type { ServerRow, ServerState } from '@shared/wireRows';
import type { PaneState } from './frames';

/** What this page's own cc is called beside the servers it shows. */
export const MAIN_NAME = 'Main';

const STATE_WORDS: Record<Exclude<ServerState, 'ok'>, string> = {
  checking: 'connecting', unreachable: 'offline', login_refused: 'login refused', not_cc: 'not a cc', outdated: 'too old', self: 'this cc itself',
};

/** An icon's name: the cc, how many of its sessions wait on the user, and its state when it is not simply up. */
export function iconLabel(name: string, waiting: number | null, state: ServerState = 'ok'): string {
  return [name, waiting ? `${waiting} waiting` : '', state === 'ok' ? '' : STATE_WORDS[state]].filter(Boolean).join(', ');
}

export type PaneText = { title: string; text?: string; retry?: boolean; edit?: boolean; again?: boolean };

const cause = (detail: string | null) => (detail ? ` (${detail})` : '');

/** What the content area says while `server`'s page cannot show, and what the user can do there. `slow`: its page is taking long to open. */
export function paneText({ name, url, hasLogin, status: { detail } }: ServerRow, state: PaneState, slow = false): PaneText {
  switch (state) {
    case 'checking': return { title: `Connecting to ${name}…` };
    case 'opening': return { title: `Opening ${name}…`, ...(slow ? { text: 'This takes longer than usual.', again: true } : {}) };
    case 'unreachable': return { title: `${name} is offline`, text: `${MAIN_NAME} cannot reach ${url}${cause(detail)}. It opens by itself once it answers.`, retry: true };
    case 'login_refused': return hasLogin
      ? { title: `${name} refused the login`, text: `${url} does not accept the stored user name and password.`, retry: true, edit: true }
      : { title: `${name} asks for a login`, text: `${url} wants a user name and password, and none is stored.`, edit: true };
    case 'not_cc': return { title: `${name} is not a cc`, text: `Something answers at ${url}, but it is not a cc${cause(detail)}.`, retry: true, edit: true };
    case 'outdated': return { title: `${name} is too old to show here`, text: 'Update that cc. If it was just updated, it may still be building its interface. It opens by itself when it is ready.', retry: true };
    case 'self': return { title: `${name} is this cc itself`, text: `${url} leads back to ${MAIN_NAME}. Change the address, or remove this server.`, edit: true };
  }
}
