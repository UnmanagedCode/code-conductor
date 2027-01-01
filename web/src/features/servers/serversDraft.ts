// The unsaved Add or Edit of Settings → Servers. At module scope, because Settings
// remounts a section on every switch, and apart from the section, which loads on
// first use, so a server's own message can open the form on it.
import type { ServerRow } from '@shared/wireRows';
import { createStore } from '@/state/createStore';
import type { TestResult } from './api';
import { toast } from '@/ui/feedback';

/** What saving does with a stored login. */
export type LoginChoice = 'keep' | 'replace' | 'remove';
/** `color` null: the first unused one. */
export type ServerForm = { name: string; letters: string; url: string; color: string | null; loginChoice: LoginChoice; user: string; password: string };
export type ServersDraft = {
  editing: Pick<ServerRow, 'id' | 'name' | 'hasLogin'> | null;
  form: ServerForm;
  /** What the last test found, while the form is still the one tested. */
  finding: TestResult | null;
  status: string | null;
  busy: boolean;
};

/** A new `form` object each time: a running test or save knows its form by it, since that form takes no edits meanwhile. */
const empty = (): ServersDraft => ({
  editing: null, form: { name: '', letters: '', url: '', color: null, loginChoice: 'keep', user: '', password: '' }, finding: null, status: null, busy: false,
});

export const serversDraftStore = createStore<ServersDraft>(empty());

export const closeServerForm = (): void => { serversDraftStore.set(empty()); };

export type AddressedRow = ServerRow & { url: string };
/** Whether a server has an address to edit: one that dials in has none. */
export const hasAddress = (server: ServerRow): server is AddressedRow => server.url !== null;

/** Refused while a test or save runs: what was typed for it would be lost before its answer is known. */
export function openServerForm({ id, name, letters, url, color, hasLogin }: AddressedRow): void {
  if (serversDraftStore.get().busy) { toast.info('A test or save is still running', 'Try again when it has its result.'); return; }
  const { form, ...rest } = empty();
  serversDraftStore.set({ ...rest, editing: { id, name, hasLogin }, form: { ...form, name, letters, url, color } });
}

/** A change makes the last test's finding and any refusal out of date. While a test or save runs, the form takes none. */
export const editServerForm = (patch: Partial<ServerForm>): void => {
  if (serversDraftStore.get().busy) return;
  serversDraftStore.set((s) => ({ form: { ...s.form, ...patch }, finding: null, status: null }));
};
