// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
// Pins the addressable commit history (embedding's `openView` route): `#commits/<project>[/<worktree>]` opens the history on
// those params, names encoded; plain `#commits` still reads the params openCommits stored.
import '@/test/browserHash';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { parseHash, syncRoute } from '@/state/route';
import { routeFetch } from '@/test/routeFetch';
import { settle } from '@/test/settle';
import { CommitsView } from './CommitsView';
import { viewStore } from './api';

const LIST = { branch: 'b', truncated: false, limit: 100, hasUncommitted: false, aheadCount: 0, aheadOf: null, commits: [] };

beforeEach(() => { viewStore.set({ review: null, commits: null }); });
afterEach(() => { cleanup(); history.replaceState(null, '', '/'); syncRoute(); vi.unstubAllGlobals(); });

describe('parseHash', () => {
  it('reads the project and optional worktree of a commits route, decoded', () => {
    expect(parseHash('#commits/my%20proj')).toMatchObject({ view: 'commits', commits: { project: 'my proj', worktree: null } });
    expect(parseHash('#commits/p/wt%2F1')).toMatchObject({ view: 'commits', commits: { project: 'p', worktree: 'wt/1' } });
  });
  it('a malformed escape is not a view and never throws', () => {
    expect(parseHash('#commits/%')).toMatchObject({ view: 'session', commits: null });
    expect(parseHash('#commits/p/%E0%A4%A')).toMatchObject({ view: 'session', commits: null });
    expect(parseHash('#plugin/%')).toMatchObject({ view: 'session', pluginId: null });
  });
  it('plain #commits carries no params', () => {
    expect(parseHash('#commits')).toMatchObject({ view: 'commits', commits: null });
  });
});

describe('CommitsView', () => {
  const mount = async (hash: string) => {
    history.replaceState(null, '', `/${hash}`);
    syncRoute();
    render(<TooltipProvider><CommitsView /></TooltipProvider>);
    await settle();
  };

  it('opens the history named by the route', async () => {
    const calls = routeFetch({ 'GET /api/projects/p/worktrees/wt/commits': () => ({ json: LIST }) });
    await mount('#commits/p/wt');
    expect(calls.map((c) => `${c.method} ${c.url}`)).toContain('GET /api/projects/p/worktrees/wt/commits');
    expect(screen.getByRole('button', { name: 'Sync' })).toBeTruthy();
  });

  it('a project route reads the project history', async () => {
    const calls = routeFetch({ 'GET /api/projects/p/commits': () => ({ json: LIST }) });
    await mount('#commits/p');
    expect(calls.map((c) => `${c.method} ${c.url}`)).toContain('GET /api/projects/p/commits');
  });

  it('plain #commits still reads the stored params, and the route wins over them', async () => {
    viewStore.set({ commits: { project: 'stored', worktree: null } });
    const calls = routeFetch({ 'GET /api/projects/': () => ({ json: LIST }) });
    await mount('#commits');
    expect(calls.map((c) => c.url)).toContain('/api/projects/stored/commits');
    cleanup();
    await mount('#commits/other');
    expect(calls.map((c) => c.url)).toContain('/api/projects/other/commits');
  });
});
