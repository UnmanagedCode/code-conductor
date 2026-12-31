// The unsaved Add or Edit of Settings → Servers. At module scope, because Settings
// remounts a section on every switch, and apart from the section, which loads on
// first use, so a server's own message can open the form on it.
import type { ServerRow } from '@shared/wireRows';
import { createStore } from '@/state/createStore';
import type { TestResult } from '@/features/servers/api';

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

const EMPTY: ServersDraft = {
  editing: null, form: { name: '', letters: '', url: '', color: null, loginChoice: 'keep', user: '', password: '' }, finding: null, status: null, busy: false,
};

export const serversDraftStore = createStore<ServersDraft>(EMPTY);

export const closeServerForm = (): void => { serversDraftStore.set(EMPTY); };

export function openServerForm({ id, name, letters, url, color, hasLogin }: ServerRow): void {
  serversDraftStore.set({ ...EMPTY, editing: { id, name, hasLogin }, form: { ...EMPTY.form, name, letters, url, color } });
}

/** A change makes the last test's finding and any refusal out of date. While a test or save runs, the form takes none. */
export const editServerForm = (patch: Partial<ServerForm>): void => {
  if (serversDraftStore.get().busy) return;
  serversDraftStore.set((s) => ({ form: { ...s.form, ...patch }, finding: null, status: null }));
};
