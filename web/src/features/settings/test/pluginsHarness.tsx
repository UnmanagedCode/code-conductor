import { expect, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { syncRoute, useRoute } from '@/state/route';
import { PluginsSection } from '../PluginsSection';
import { SettingsView } from '../SettingsView';
import type { LibraryEntry, PluginRow } from '../pluginLogic';
import { mockFetch } from './fetchMock';

// Shared by the Plugins tests: the section GET routes, the render wrappers, and the Settings-host navigation helpers.

export type Skip = { dir: string; file: string | null; reason: string };
export type Project = { name: string; worktrees: { worktreeName?: string }[] };
export type PluginsData = { rows: PluginRow[]; library: LibraryEntry[]; skipped: Skip[]; projects: Project[] };

/** Routes the section's GETs (read at request time from `data()`), Archived, and a test's own routes. */
export function servePlugins(data: () => PluginsData, extra: Parameters<typeof mockFetch>[0] = {}) {
  return mockFetch({
    'GET /api/plugins': () => ({ rows: data().rows, notices: [] }),
    'GET /api/projects': () => data().projects,
    'GET /api/plugins/library': () => ({ entries: data().library, skipped: data().skipped }),
    'GET /api/archived': () => ({ groups: [] }),
    ...extra,
  });
}

/** The section alone, on its list. */
export function wrap() {
  history.replaceState(null, '', '/#settings/plugins');
  syncRoute();
  return render(<TooltipProvider><PluginsSection /></TooltipProvider>);
}

function Host() {
  const route = useRoute();
  return route.view === 'settings' ? <SettingsView /> : <div data-testid="elsewhere" />;
}
export function openAt(hash: string) {
  history.replaceState(null, '', `/${hash}`);
  syncRoute();
  return render(<TooltipProvider><Host /></TooltipProvider>);
}
const heading = (name: string) => screen.findByRole('heading', { level: 2, name });
const SECTION_HEADING = { plugins: 'Plugins', archived: 'Archived' } as const;
export type Section = keyof typeof SECTION_HEADING;
export async function switchTo(section: Section) {
  fireEvent.click(within(screen.getByRole('navigation', { name: 'Settings sections' })).getByRole('link', { name: SECTION_HEADING[section] }));
  expect(location.hash).toBe(`#settings/${section}`);
  await heading(SECTION_HEADING[section]);
}
export async function leaveAndReenter(section: Section) {
  act(() => { history.replaceState(null, '', '/#session=x'); syncRoute(); });
  expect(document.querySelector('[data-settings-view]')).toBeNull();
  act(() => { history.replaceState(null, '', `/#settings/${section}`); syncRoute(); });
  await heading(SECTION_HEADING[section]);
}

const list = () => screen.queryByRole('region', { name: 'Plugins' });
/** The list's group headings, in order, without their counts. */
export const groupNames = () => Array.from(list()?.querySelectorAll('h3') ?? []).map((h) => h.firstChild?.textContent ?? '');
/** The names of the plugins in the list, or in the group with this heading, in order. */
export function listed(group?: string): string[] {
  const scope = group === undefined ? list() : Array.from(list()?.querySelectorAll('h3') ?? []).find((h) => h.firstChild?.textContent === group)?.parentElement;
  return Array.from(scope?.querySelectorAll('li') ?? []).map((li) => li.querySelector('button')?.textContent ?? '');
}
export const queryRow = (name: string) =>
  (Array.from(list()?.querySelectorAll('li') ?? []).find((li) => li.querySelector('button')?.textContent === name) ?? null) as HTMLElement | null;
export function row(name: string): HTMLElement {
  const found = queryRow(name);
  expect(found, `the list's row of ${name}`).not.toBeNull();
  return found!;
}
export const nameButton = (name: string) => within(row(name)).getByRole('button', { name }) as HTMLButtonElement;
/** The row's action button, or null when it has none. */
export const rowAction = (name: string) => (within(row(name)).getAllByRole('button')[1] ?? null) as HTMLButtonElement | null;
/** What the row says its plugin's status is: the text its name button is described by. */
export const statusText = (name: string) => document.getElementById(nameButton(name).getAttribute('aria-describedby') ?? '')?.textContent ?? '';
/** Whether a control refuses a click: disabled, or the running action's own button, which stays focusable. */
export const locked = (el: HTMLElement) => (el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true';

export const queryDetails = (name?: string) => screen.queryByRole('article', name === undefined ? undefined : { name });
/** The details shown, of the plugin `name` when given. */
export function details(name?: string): HTMLElement {
  const found = queryDetails(name);
  expect(found, `the details of ${name ?? 'a plugin'}`).not.toBeNull();
  return found!;
}
/** Selects a plugin in the list, going up to the list first when its page is all that shows. */
export function openPlugin(name: string): HTMLElement {
  if (!queryRow(name)) backToList();
  fireEvent.click(nameButton(name));
  return details(name);
}
export function backToList() {
  const back = screen.queryByRole('button', { name: 'All plugins' });
  if (back) fireEvent.click(back);
}
export const control = (name: string) => within(details()).getByRole('button', { name }) as HTMLButtonElement;
export const queryControl = (name: string | RegExp) => within(details()).queryByRole('button', { name }) as HTMLButtonElement | null;
/** The details' progress or result: its text, tone and output; empty strings when there is none. */
export function strip() {
  const el = queryDetails()?.querySelector('[data-plugin-strip]');
  const status = el?.querySelector<HTMLElement>('[role="status"]');
  return { text: status?.textContent ?? '', tone: status?.dataset.tone ?? 'absent', output: el?.querySelector('pre')?.textContent ?? '' };
}
/** Every line under the page's header, in order: the list line, then notices and load errors. */
export const lines = () => Array.from(document.querySelectorAll<HTMLElement>('[data-plugins-lines] > [role="status"]'));
export const line = () => lines()[0]?.textContent ?? '';
export const lineTone = () => lines()[0]?.dataset.tone ?? 'absent';
/** The fact with this name in the details, or null. */
export const fact = (name: string) => (Array.from(queryDetails()?.querySelectorAll('dt') ?? []).find((t) => t.textContent === name)?.nextElementSibling ?? null) as HTMLElement | null;

const observed: { cb: (entries: unknown[]) => void; targets: Set<Element> }[] = [];
let width = 0;
const isSection = (el: Element) => el.hasAttribute('data-plugins-page');
/** Gives the Plugins section a width (happy-dom has none, which is one pane). Undone by `vi.restoreAllMocks` and `vi.unstubAllGlobals`. */
export function stubSectionWidth(px: number) {
  width = px;
  observed.length = 0;
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) { return isSection(this) ? width : 0; });
  vi.stubGlobal('ResizeObserver', class {
    private rec = { cb: (() => {}) as (entries: unknown[]) => void, targets: new Set<Element>() };
    constructor(cb: (entries: unknown[]) => void) { this.rec.cb = cb; observed.push(this.rec); }
    observe(el: Element) { this.rec.targets.add(el); }
    unobserve(el: Element) { this.rec.targets.delete(el); }
    disconnect() { this.rec.targets.clear(); }
  });
}
/** The section, already rendered, becomes `px` wide. */
export function resizeSection(px: number) {
  width = px;
  act(() => {
    for (const o of observed) for (const el of o.targets) if (isSection(el)) o.cb([{ target: el, contentRect: { width: px } }]);
  });
}
