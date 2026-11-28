import { expect } from 'vitest';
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

export const wrap = () => render(<TooltipProvider><PluginsSection /></TooltipProvider>);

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

/** Radix Tabs select on mouse-down, not click. */
export function showTab(name: 'installed' | 'library') {
  fireEvent.mouseDown(screen.getByRole('tab', { name: name === 'library' ? /^Library/ : /^Installed/ }), { button: 0, ctrlKey: false });
}
