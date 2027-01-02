// The connection this cc opens to another one, so that one can show it: its status
// (GET /api/servers/uplink), and the unsaved form of Settings → Servers. The two are
// apart, so a status that changes never touches what is typed.
import { bus } from '@shared/ws';
import type { UplinkRow } from '@shared/wireRows';
import { createStore } from '@/state/createStore';
import { fetchUplink } from './api';
import type { LoginForm } from './serversDraft';

/** `row` null: none is set up. */
export const uplinkStore = createStore<{ row: UplinkRow | null; loaded: boolean }>({ row: null, loaded: false });

let asked = 0;
/** The newest request whose answer still counts as old: an answer up to it is dropped. */
let settled = 0;

export async function refreshUplink(): Promise<void> {
  const mine = ++asked;
  let row: UplinkRow | null;
  try { row = await fetchUplink(); }
  catch { return; /* the next open or hint reads again */ }
  if (mine <= settled) return;
  settled = mine;
  uplinkStore.set({ row, loaded: true });
}

/** Shows what a write answered, which is the attempt it began: a refusal can be back before the next read, and would hide it. An answer to an earlier read is dropped. */
export function showUplink(row: UplinkRow): void {
  settled = asked;
  uplinkStore.set({ row, loaded: true });
}

/** Keeps the status up to date until the returned stop is called. */
export function watchUplink(): () => void {
  const ac = new AbortController();
  const refetch = () => { void refreshUplink(); };
  bus.addEventListener('open', refetch, { signal: ac.signal });
  bus.addEventListener('servers', refetch, { signal: ac.signal });
  refetch();
  return () => ac.abort();
}

export type UplinkForm = LoginForm & { url: string; key: string };
export type UplinkDraft = { open: boolean; form: UplinkForm; status: string | null; busy: boolean };

/** A new `form` object each time: a running save knows its form by it. */
const empty = (): UplinkDraft => ({ open: false, form: { url: '', key: '', loginChoice: 'keep', user: '', password: '' }, status: null, busy: false });

export const uplinkDraftStore = createStore<UplinkDraft>(empty());

export const closeUplinkForm = (): void => { uplinkDraftStore.set(empty()); };

/** Opens the form on what is stored. One that is open already stays as typed. */
export function openUplinkForm(row: UplinkRow | null): void {
  if (uplinkDraftStore.get().open) return;
  const { form, ...rest } = empty();
  uplinkDraftStore.set({ ...rest, open: true, form: { ...form, url: row?.url ?? '' } });
}

/** A change makes a refusal out of date. While a save runs, the form takes none. */
export const editUplinkForm = (patch: Partial<UplinkForm>): void => {
  if (uplinkDraftStore.get().busy) return;
  uplinkDraftStore.set((s) => ({ form: { ...s.form, ...patch }, status: null }));
};
