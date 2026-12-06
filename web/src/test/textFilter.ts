// Shared drivers for the sidebar text-filter tests: typing into the filter, reading what the tree shows,
// and answering the per-place session lists through `routeFetch`.
import { act, fireEvent } from '@testing-library/react';
import { vi } from 'vitest';
import type { RoutedCall, Route } from './routeFetch';
import { settle } from './settle';

export const filterInput = () => document.querySelector('[data-filter-input]') as HTMLInputElement;

/** Types `text` into the filter (replacing its value). */
export async function typeFilter(text: string) {
  await act(async () => { fireEvent.change(filterInput(), { target: { value: text } }); });
}

/** Advances fake time by `ms` (the debounce), then lets every answered load settle (fake timers must be installed). */
export async function advanceSearch(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  await settle();
}

/** The project rows the list shows, in order. */
export const shownProjects = () =>
  [...document.querySelectorAll('[data-project-list] [data-project-row]')].map((e) => e.getAttribute('data-project-row'));

/** A place's session rows, in order. */
export const rowIds = (key: string) =>
  [...document.querySelectorAll(`[data-session-row][data-place="${key}"]`)].map((e) => e.getAttribute('data-session-row'));

/** The text of every highlight mark under `root`. */
export const marksIn = (root: Element) => [...root.querySelectorAll('[data-match]')].map((m) => m.textContent);

export const bandOf = (workspace: string) => document.querySelector(`[data-workspace-band="${workspace}"] > button`) as HTMLElement | null;
/** A Projects-lens project row's chevron. */
export const projectToggleOf = (project: string) =>
  document.querySelector(`[data-project-list] [data-project-row="${project}"] > [data-chevron]`) as HTMLElement | null;
/** A Projects-lens worktree row's chevron, by place key. */
export const worktreeToggleOf = (placeKey: string) =>
  document.querySelector(`[data-worktree="${placeKey}"] > [data-worktree-row] > [data-chevron]`) as HTMLElement | null;
export const isOpen = (toggle: HTMLElement | null) => toggle?.getAttribute('aria-expanded') === 'true';

/** The session-list GETs among the recorded calls. */
export const sessionGets = (calls: RoutedCall[]) => calls.filter((c) => c.method === 'GET' && /\/sessions(\?|$)/.test(c.url));

/** A route answering a place's session list with `rows`. */
export const rowsRoute = (rows: unknown[]): Route => () => ({ json: rows });
