// The seeded fleet the sidebar's ownership, filter and reveal tests share: three
// conductors (A live and titled, B live and untitled, C dead with spawn history
// only), workers in a single-owner worktree, a mixed worktree and a main
// checkout, and hand-spawned sessions. Counts are asymmetric (A 5 workers, B 2,
// hand 3), so an inverted owner predicate cannot hide behind equal totals.
import { appStore } from '@/state/app';
import { conductorColor } from '@shared/conductorColor';
import { OTHER_SCOPE } from '@shared/topics';
import type { SpawnedProject } from '@shared/conductors';
import type { SidebarUi } from '@/features/sidebar/state';

export const A = 'cond-a';
export const B = 'cond-b';
export const C = 'cond-c';

export const COLOUR = { A: conductorColor(A), B: conductorColor(B), C: conductorColor(C) };
if (new Set(Object.values(COLOUR)).size !== 3) throw new Error('sidebarFleet: conductor colours must be distinct');

/** A's title. */
export const ALPHA = 'Alpha';
/** B's first prompt, and so its owner label. */
export const BRAVO = 'bravo: sweep the docs';

export const inst = (o: Record<string, any>): any => ({ id: `i-${o.sessionId}`, status: 'idle', mode: 'plan', ...o });
export const conductor = (sid: string, over: Record<string, any> = {}): any =>
  inst({ sessionId: sid, project: '.conduct', ...over });
export const worker = (sid: string, owner: string, project: string, wt: string | null = null, over: Record<string, any> = {}): any =>
  inst({
    sessionId: sid, project, conducted: true, rootSessionId: owner,
    worktree: wt ? { worktreeName: wt } : null, firstPrompt: `${sid} prompt`, ...over,
  });
export const hand = (sid: string, project: string, wt: string | null = null, over: Record<string, any> = {}): any =>
  inst({
    sessionId: sid, project, conducted: false, persistent: true, rootSessionId: null,
    worktree: wt ? { worktreeName: wt } : null, firstPrompt: `${sid} prompt`, ...over,
  });
export const proj = (name: string, over: Record<string, any> = {}): any => ({
  name, path: `/p/${name}`, workspace: null, system: 'local', remoteId: null, isGitRepo: false, worktrees: [],
  sessions: { count: 0, archivedCount: 0, handCount: 0, lastActivity: 0 }, ...over,
});
export const wt = (name: string, over: Record<string, any> = {}): any => ({
  worktreeName: name, branch: `cc/${name}`, baseBranch: 'main', baseSha: 'deadbeef0000', sessions: { count: 0, lastActivity: 0 }, ...over,
});
export const disk = (sessionId: string, firstPrompt: string, over: Record<string, any> = {}): any => ({ sessionId, firstPrompt, lastActivity: 1, ...over });

export type Fleet = {
  projects: any[];
  workspaces: string[];
  instances: any[];
  conductSessions: any[];
  conductorSpawns: Record<string, SpawnedProject[]>;
};

/** A fresh fleet on every call. Only `hand` has disk sessions, so every other list is live-only until a test adds rows. */
export function fleet(): Fleet {
  // Distinct, descending response times fix the row order.
  const instances = [
    conductor(A, { title: ALPHA }),
    conductor(B, { persistent: true, firstPrompt: BRAVO }),
    worker('wa-solo1', A, 'solo', 'solo-a'),
    worker('wa-solo2', A, 'solo', 'solo-a'),
    worker('wa-mix', A, 'mixed', 'mix'),
    worker('wa-main1', A, 'main'),
    worker('wa-main2', A, 'main'),
    worker('wb-mix', B, 'mixed', 'mix'),
    worker('wb-main', B, 'main'),
    hand('h-solo', 'solo', 'solo-a'),
    hand('h-mix', 'mixed', 'mix'),
    hand('h-hand', 'hand'),
  ].map((i, n) => ({ ...i, lastResponseAt: 1000 - n }));
  return {
    projects: [
      proj('solo', { workspace: 'Acme', isGitRepo: true, worktrees: [wt('solo-a')] }),
      proj('mixed', { workspace: 'Acme', isGitRepo: true, worktrees: [wt('mix')] }),
      proj('main', { isGitRepo: true }),
      proj('hand', { sessions: { count: 2, archivedCount: 0, handCount: 2, lastActivity: 5 } }),
      proj('idle'),
    ],
    workspaces: ['Acme'],
    instances,
    conductSessions: [
      { sessionId: B, firstPrompt: BRAVO, lastActivity: 200 },
      { sessionId: C, firstPrompt: 'charlie: an old run', lastActivity: 50 },
    ],
    conductorSpawns: {
      [A]: [{ project: 'idle', lastSpawnAt: '2026-01-02T00:00:00Z', worktrees: [] }],
      [C]: [{ project: 'idle', lastSpawnAt: '2026-01-01T00:00:00Z', worktrees: [] }],
    },
  };
}

/** The rows the fleet's rows sit in, open: members of a closed workspace or worktree row don't render. */
export const FLEET_UI: Pick<SidebarUi, 'expandedWorkspaces' | 'expandedWorktrees'> = {
  expandedWorkspaces: ['Acme'],
  expandedWorktrees: ['solo:solo-a', 'mixed:mix'],
};

export function seed(over: Partial<ReturnType<typeof appStore.get>> = {}) {
  appStore.set({
    connection: 'open', everDropped: false, activeId: null, sidebarStatus: null, staleLists: [],
    projects: [], workspaces: [], conductSessions: [], conductorSpawns: {}, instances: [],
    ...over,
  });
}

export const seedFleet = (f: Fleet, over: Partial<ReturnType<typeof appStore.get>> = {}) => seed({ ...f, ...over });

export const el = (sel: string) => document.querySelector(sel) as HTMLElement;
export const rowOf = (sid: string) => el(`[data-session-row="${sid}"] > [data-row]`);
/** A session row's open button: its keyboard target, accessible name and tooltip. */
export const openOf = (sid: string) => rowOf(sid).querySelector('[data-row-open]') as HTMLElement;
export const labelOf = (sid: string) => rowOf(sid).querySelector('span.truncate') as HTMLElement;
export const headOf = (wtName: string) => el(`[data-worktree-row="${wtName}"]`);
export const projectRowOf = (name: string) => el(`[data-project-row="${name}"]`);
/** Whether `node` carries an owner colour, and which: the inline `--owner-color` is the contract, not the bar's classes. */
export const barOf = (node: HTMLElement): { bar: boolean; color: string } => {
  const color = node.style.getPropertyValue('--owner-color');
  return { bar: color !== '', color };
};
export const NO_BAR = { bar: false, color: '' };

// Conductors lens and needs-you strip (card 2026-0629)
export const blockOf = (sid: string) => el(`[data-conductor="${sid}"]`);
export const conductorRowOf = (sid: string) => el(`[data-conductor="${sid}"] > [data-row]`);
export const conductorOpenOf = (sid: string) => conductorRowOf(sid).querySelector('[data-row-open]') as HTMLElement;
export const conductorDotOf = (sid: string) => conductorRowOf(sid).querySelector('[data-dot]') as HTMLElement;
export const stripEntryOf = (sid: string) => el(`[data-strip-entry="${sid}"] > button`);

// Conductors lens: a conductor's expanded tree and a topic section's Inactive group (the one Other section's with no topics)
export const treeOf = (sid: string) => blockOf(sid).querySelector('[data-conductor-tree]') as HTMLElement | null;
export const inactiveGroup = (key: string = OTHER_SCOPE) => document.querySelector(`[data-conductors-inactive="${key}"]`) as HTMLElement | null;

// Needs-you strip: its groups and their entries in order, a group's head counts, an entry's label, × and auto-resume badge
export const stripGroups = () => [...document.querySelectorAll('[data-strip-group]')].map((g) => g.getAttribute('data-strip-group'));
export const stripSids = (group: string) => [...document.querySelectorAll(`[data-strip-group="${group}"] [data-strip-entry]`)].map((e) => e.getAttribute('data-strip-entry'));
/** The numbers a group's head shows, in order: its entry count, then (Finished only) its unread count. */
export const stripHeadCounts = (group: string) => (el(`[data-strip-group="${group}"] > button`).textContent?.match(/\d+/g) ?? []).map(Number);
export const stripLabelOf = (sid: string) => stripEntryOf(sid).querySelector('[data-strip-label]') as HTMLElement | null;
/** The buttons in a strip entry's row other than the entry itself: its × and nothing else. */
export const stripClosesOf = (sid: string) => [...el(`[data-strip-entry="${sid}"]`).querySelectorAll('button')].filter((b) => b !== stripEntryOf(sid));
export const stripBadgeOf = (sid: string) => stripEntryOf(sid).querySelector('[data-resume-badge]') as HTMLElement | null;

// Section leads (conducted sessions in `.conduct`)
export const sectionLead = (sid: string, owner: string, over: Record<string, any> = {}): any =>
  worker(sid, owner, '.conduct', null, { playbook: 'section-lead', stage: 'section-lead', ...over });

/**
 * A lead (L), a hand-launched conductor (H), a section lead (SL) of L, an ordinary worker of L (LW), the section
 * lead's own worker (SW, which the server reports under the root owner L) and a hand session (HS).
 */
export function sectionLeadFleet(): Fleet {
  const instances = [
    conductor('L', { title: 'Lead' }),
    conductor('H', { persistent: true, firstPrompt: 'hand conductor' }),
    sectionLead('SL', 'L', { title: 'Section' }),
    worker('LW', 'L', 'alpha'),
    worker('SW', 'L', 'beta', null, { callerInstanceId: 'i-SL' }),
    hand('HS', 'alpha'),
  ].map((i, n) => ({ ...i, lastResponseAt: 1000 - n }));
  return {
    projects: [proj('alpha'), proj('beta')],
    workspaces: [],
    instances,
    conductSessions: [{ sessionId: 'SL', firstPrompt: 'section brief', lastActivity: 300, conducted: true }],
    conductorSpawns: {},
  };
}
