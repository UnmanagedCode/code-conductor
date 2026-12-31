// What a user does with the servers: switch, manage, remove.
import { flushSync } from 'react-dom';
import { forgetServer } from '@shared/pageScope';
import { closeSidebarOnMobile, openAtOnce } from '@/app/ui';
import { openSettings } from '@/features/views/api';
import { openServerForm } from '@/features/settings/serversDraft';
import type { ServerRow } from '@shared/wireRows';
import { deleteServer } from './api';
import { openMenuOf } from './frames';
import { dropPlace, selectServer, selectedStore } from './places';
import { dropServer, refreshServers } from './store';

/** A pick in a phone menu: the cc picked shows with its own menu open, so the bar stays where it is. The cc already shown is no pick: its menu stays as it was opened. */
export function selectFromMenu(id: string | null): void {
  if (id === selectedStore.get().id) return;
  selectServer(id);
  if (id !== null) { openMenuOf(id); return; }
  window.focus();
  openAtOnce();
}

/** The `+`: this cc's Settings → Servers. */
export function manageServers(): void {
  selectServer(null);
  closeSidebarOnMobile();
  openSettings('servers');
}

/** This cc's Settings → Servers with `server` in the form. */
export function editServer(server: ServerRow): void {
  openServerForm(server);
  manageServers();
}

/**
 * Removes a server the user confirmed removing, and what this browser stored for it. The only caller of forgetServer: a
 * server that leaves the list any other way keeps its entries. Throws the server's refusal, with nothing deleted.
 */
export async function removeServer(id: string): Promise<void> {
  await deleteServer(id);
  // The frame leaves the DOM here, and its page writes its unsent text as it goes.
  flushSync(() => dropServer(id));
  dropPlace(id);
  forgetServer(id);
  await refreshServers();
}
