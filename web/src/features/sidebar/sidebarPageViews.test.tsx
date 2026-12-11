// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
// Pins A3 (full-page destinations — Settings, Costs, commit history, the Switch app button's plugin entries, plugins' ⋮ items —
// are hidden without `hostViews=1`, and with it each posts `openView` with its exact route and navigates nowhere locally)
// and A4's theme option (`themeToggle=0` hides the toggle; shown by default).
import '@/test/browserHash';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, within } from '@testing-library/react';

vi.mock('@shared/ws', () => ({ bus: new EventTarget(), connect: vi.fn(), send: vi.fn() }));
vi.mock('@/features/notifications/NotifyToggle', () => ({ NotifyToggle: () => null }));

import { catalogStore, type PluginRow } from '@/features/views/plugins';
import { openSwitcher, pickApp } from '@/features/views/test/pluginHost';
import { FLEET_UI, headOf, projectRowOf } from '@/test/sidebarFleet';
import { closeRowMenu, openProjectMenu, openWorktreeMenu, pickProjectMenuItem, pickWorktreeMenuItem, rowMenuItemLabel, rowMenuItems } from '@/test/rowMenu';
import { settle } from '@/test/settle';
import { endPage, mountPage } from './test/sidebarPage';

afterEach(endPage);

const PLUGIN: PluginRow = {
  id: 'alpha', name: 'Alpha', navLabel: 'Alpha', enabled: true, hasFrontend: true,
  menuItems: [{ label: 'Board', scope: 'project', path: '/board' }, { label: 'Diff', scope: 'worktree', path: '/diff' }],
};
const routes = { 'GET /api/plugins': () => ({ json: { rows: [PLUGIN] } }) };
const open = (search: string) => mountPage(search, { lens: 'projects', ui: FLEET_UI, routes });
const views = (host: { of(t: string): any[] }) => host.of('openView').map((m) => m.route);
const click = async (el: HTMLElement) => { await act(async () => { fireEvent.click(el); }); await settle(); };
const projectsActions = async () => {
  const trigger = screen.getByRole('button', { name: 'Project actions' });
  await act(async () => { trigger.focus(); fireEvent.keyDown(trigger, { key: 'ArrowDown' }); });
  await settle();
  return screen.getByRole('menu');
};
/** A row's own slot box (`[data-lead]`), never one in the rows below it. */
const slotOf = (row: HTMLElement) => row.querySelector<HTMLElement>(':scope > [data-line] [data-lead]');

describe('without hostViews (A3 off)', () => {
  it('hides Settings, Costs, commit history and the plugins\' entries, and the header shows the plain cc title', async () => {
    catalogStore.set({ apps: [PLUGIN] });
    const { host } = await open('?view=sidebar');
    expect(screen.queryByRole('button', { name: /^(Close )?[Ss]ettings$/ })).toBeNull();
    expect(screen.queryAllByRole('button', { name: 'Commit history' })).toHaveLength(0);
    expect(projectRowOf('solo'), 'control: the project row shows').not.toBeNull();
    expect(headOf('solo-a'), 'control: the worktree head shows').not.toBeNull();
    expect(headOf('solo-a').querySelector('.lucide-git-branch'), 'no dead history glyph on the worktree head').toBeNull();
    expect(document.querySelector('[data-app-switcher]')).toBeNull();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toContain('Code Conductor');
    const menu = await projectsActions();
    expect(rowMenuItems(menu).map((i) => rowMenuItemLabel(i).trim())).toEqual(['New project', 'Add existing directory', 'New workspace']);
    await act(async () => { fireEvent.keyDown(menu, { key: 'Escape' }); });
    await settle();
    const pm = await openProjectMenu(projectRowOf('solo'));
    expect(rowMenuItems(pm).map(rowMenuItemLabel), 'no plugin items in the project ⋮').not.toContain('Board');
    await closeRowMenu();
    const wm = await openWorktreeMenu(headOf('solo-a'));
    expect(rowMenuItems(wm).map(rowMenuItemLabel), 'no plugin items in the worktree ⋮').not.toContain('Diff');
    await closeRowMenu();
    expect(host.posted).toEqual([]);
  });

  // Invariant: with the commit-history button hidden a worktree row still reserves its slot, so its text never moves.
  it('a worktree row keeps its slot, empty', async () => {
    await open('?view=sidebar');
    const slot = slotOf(headOf('solo-a'));
    expect(slot, 'the slot box renders').not.toBeNull();
    expect(slot!.childElementCount, 'and holds nothing').toBe(0);
  });
});

describe('with hostViews=1 (A3 on)', () => {
  it('Settings and Costs are handed to the host, and navigate nowhere here', async () => {
    const push = vi.spyOn(history, 'pushState');
    const { host } = await open('?view=sidebar&hostViews=1');
    await click(screen.getByRole('button', { name: 'Settings' }));
    const menu = await projectsActions();
    await click(within(menu).getByRole('menuitem', { name: 'Costs' }));
    expect(views(host)).toEqual(['#settings', '#costs']);
    expect(host.posted.every((p) => typeof p.origin === 'string' && p.origin !== '*')).toBe(true);
    expect(location.hash).toBe('');
    expect(push).not.toHaveBeenCalled();
  });

  it('a project\'s and a worktree\'s commit history carry their names, encoded', async () => {
    const push = vi.spyOn(history, 'pushState');
    const { host } = await open('?view=sidebar&hostViews=1');
    await click(within(projectRowOf('solo')).getByRole('button', { name: 'Commit history' }));
    await click(within(headOf('solo-a')).getByRole('button', { name: 'Commit history' }));
    expect(views(host)).toEqual(['#commits/solo', '#commits/solo/solo-a']);
    expect(location.hash).toBe('');
    expect(push).not.toHaveBeenCalled();
  });

  it('a worktree row\'s slot holds its commit-history button', async () => {
    await open('?view=sidebar&hostViews=1');
    const slot = slotOf(headOf('solo-a'));
    expect(slot && within(slot).getByRole('button', { name: 'Commit history' })).toBeTruthy();
  });

  it('the header\'s Switch app button lists the plugin and a pick is handed over, docking nothing', async () => {
    // Invariant: the embed contract: the named Switch app button sits beside a static title, Conductor is checked, a pick posts openView and neither navigates nor docks here.
    const push = vi.spyOn(history, 'pushState');
    const { host } = await open('?view=sidebar&hostViews=1');
    const h1 = screen.getByRole('heading', { level: 1 });
    expect(h1.textContent, 'the title is static').toContain('Code Conductor');
    expect(h1.querySelector('button'), 'the title holds no button').toBeNull();
    expect(document.querySelectorAll('[data-app-switcher]'), 'exactly one Switch app button').toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Switch app' }).closest('[data-sidebar]'), 'in the sidebar header').not.toBeNull();
    const menu = await openSwitcher();
    const [conductor] = menu.querySelectorAll('[role="menuitemradio"]');
    expect(conductor?.getAttribute('aria-checked'), 'Conductor is the checked entry').toBe('true');
    await act(async () => { fireEvent.keyDown(menu, { key: 'Escape' }); });
    await settle();
    await pickApp('alpha');
    expect(views(host)).toEqual(['#plugin/alpha/']);
    expect(push).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem('code-conductor:plugin-dock') ?? '{"id":null}').id, 'nothing docked').toBeNull();
  });

  it('a plugin\'s ⋮ items open its page with the row\'s scope in the route', async () => {
    const { host } = await open('?view=sidebar&hostViews=1');
    await pickProjectMenuItem(projectRowOf('solo'), 'Board');
    await pickWorktreeMenuItem(headOf('solo-a'), 'Diff');
    expect(views(host)).toEqual(['#plugin/alpha/board?ccProject=solo', '#plugin/alpha/diff?ccProject=solo&ccWorktree=solo-a']);
  });

  it('a persisted dock does not capture the pick', async () => {
    localStorage.setItem('code-conductor:plugin-dock', JSON.stringify({ id: 'alpha', subpath: '/', mode: 'split' }));
    const { host } = await open('?view=sidebar&hostViews=1');
    await pickProjectMenuItem(projectRowOf('solo'), 'Board');
    expect(views(host)).toEqual(['#plugin/alpha/board?ccProject=solo']);
  });
});

describe('the theme toggle (A4)', () => {
  it('shows by default and hides with themeToggle=0', async () => {
    await open('?view=sidebar');
    expect(screen.getByRole('button', { name: /^(Light|Dark) theme$/ })).toBeTruthy();
    endPage();
    await open('?view=sidebar&themeToggle=0');
    expect(screen.queryByRole('button', { name: /^(Light|Dark) theme$/ })).toBeNull();
    expect(document.querySelector('[data-sidebar-footer]'), 'control: the footer still shows').not.toBeNull();
  });
});
