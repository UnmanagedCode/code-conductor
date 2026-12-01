// Worktree sync / merge / lock and the rebase-prompt consent flow
// (app/sessionActions.ts). A blocked sync may start a turn in the session on
// that worktree, so it is only ever done with the user's consent, asked of the
// session on THE TARGET worktree, and never of a dead one.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const confirmAnswer = { value: true };
const confirms: string[] = [];
const toasts: string[] = [];
vi.mock('@/ui/feedback', () => ({
  confirmDialog: vi.fn(async (opts: any) => { confirms.push(`${opts.title}\n${opts.description ?? ''}`); return confirmAnswer.value; }),
  toast: Object.fromEntries(['error', 'success', 'info', 'warning'].map((k) => [k, (t: string, d?: string) => toasts.push(`${t}\n${d ?? ''}`)])),
}));
const refreshProjectsError: { value: Error | null } = { value: null };
vi.mock('./controller', () => ({
  refreshProjects: vi.fn(async () => { if (refreshProjectsError.value) throw refreshProjectsError.value; }),
  refreshInstances: vi.fn(async () => {}),
  selectInstance: vi.fn(),
  send: vi.fn(),
}));

import { appStore } from '@/state/app';
import type { Instance } from '@/state/types';
import * as controller from './controller';
import { mergeWorktree, removeWorktree, setWorktreeLock, syncWorktree } from './sessionActions';

type Call = { url: string; method?: string; body?: any };
let calls: Call[] = [];
let bodies: { sync?: any; merge?: any; lock?: any; rebasePrompt?: any } = {};

beforeEach(() => {
  calls = [];
  bodies = {};
  confirms.length = 0;
  toasts.length = 0;
  confirmAnswer.value = true;
  refreshProjectsError.value = null;
  vi.mocked(controller.refreshProjects).mockClear();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method, ...(init.body !== undefined ? { body: JSON.parse(String(init.body)) } : {}) });
    const body = url.endsWith('/rebase-prompt') ? bodies.rebasePrompt
      : url.endsWith('/sync') ? bodies.sync
      : url.endsWith('/merge') ? bodies.merge
      : url.endsWith('/lock') ? bodies.lock : undefined;
    return { ok: true, status: 200, json: async () => body };
  }));
  appStore.set({ activeId: null, instances: [] });
});

const ID = 'inst-1';
const TARGET = { project: 'demo', worktree: 'wt-a' };
const BLOCKED = { ok: true, action: 'rebase-conflict', ahead: 1, behind: 1, branch: 'code-conductor/wt-a', baseBranch: 'main', baseSha: 'abcdef012345', rebasePrompt: 'x' };
const SENT = { ok: true, action: 'rebase-prompt-sent', blocker: 'conflict' };
const inst = (id: string, worktree: string | null, extra: Partial<Instance> = {}): Instance => ({
  id, project: 'demo', sessionId: `sid-${id}-abcdef`, status: 'idle', mode: 'plan', title: `title ${id}`,
  worktree: worktree ? { worktreeName: worktree, branch: `code-conductor/${worktree}`, baseBranch: 'main', baseSha: 'abcdef012345', postWorktreeCreate: null } : null, ...extra,
});
const setState = (activeId: string | null, instances: Instance[]) => appStore.set({ activeId, instances });
const posts = (suffix: string) => calls.filter((c) => c.url.endsWith(suffix));
const toastText = () => toasts.join('\n');

describe('rebase-prompt consent (untargeted header sync)', () => {
  const LIVE = inst(ID, 'wt-a', { sessionId: 'sid-abcdef12', title: 'auth worker' });
  const blocked = { ...BLOCKED, branch: 'code-conductor/auth' };

  it('declining the confirm sends no rebase prompt', async () => {
    setState(ID, [LIVE]);
    bodies = { sync: blocked, rebasePrompt: SENT };
    confirmAnswer.value = false;
    await syncWorktree();
    expect(confirms).toHaveLength(1);
    expect(posts('/rebase-prompt')).toHaveLength(0);
  });

  it('the confirm names the session that would be asked, and what blocks the sync', async () => {
    setState(ID, [LIVE]);
    bodies = { sync: blocked };
    confirmAnswer.value = false;
    await syncWorktree();
    expect(confirms[0]).toMatch(/auth worker/);
    expect(confirms[0]).toMatch(/conflicts with main/);
    expect(confirms[0]).toMatch(/starts a turn/);
  });

  it('accepting POSTs /rebase-prompt exactly once and says so', async () => {
    setState(ID, [LIVE]);
    bodies = { sync: blocked, rebasePrompt: SENT };
    await syncWorktree();
    const sent = posts('/rebase-prompt');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ url: `/api/instances/${ID}/rebase-prompt`, method: 'POST' });
    expect(toastText()).toMatch(/Rebase prompt sent/);
  });

  it('a dead session is told, not asked: no confirm and no POST, and the branch is named', async () => {
    for (const status of ['exited', 'crashed']) {
      calls = []; confirms.length = 0; toasts.length = 0;
      setState(ID, [{ ...LIVE, status }]);
      bodies = { sync: blocked, rebasePrompt: SENT };
      await syncWorktree();
      expect(confirms).toHaveLength(0);
      expect(posts('/rebase-prompt')).toHaveLength(0);
      expect(toastText()).toMatch(/No agent is running here/);
      expect(toastText()).toMatch(/code-conductor\/auth/);
    }
  });

  it('an instance missing from the list is treated as dead', async () => {
    setState(ID, []);
    bodies = { sync: blocked, rebasePrompt: SENT };
    await syncWorktree();
    expect(confirms).toHaveLength(0);
    expect(posts('/rebase-prompt')).toHaveLength(0);
    expect(toastText()).toMatch(/No agent is running here/);
  });

  it('commit-required takes the same consent path, worded for its own blocker', async () => {
    setState(ID, [LIVE]);
    bodies = { sync: { ...blocked, action: 'commit-required' } };
    confirmAnswer.value = false;
    await syncWorktree();
    expect(confirms).toHaveLength(1);
    expect(confirms[0]).toMatch(/uncommitted changes and is 1 commit\(s\) behind main/);
  });

  it('a landed sync never reaches the consent path', async () => {
    for (const action of ['already-in-sync', 'fast-forwarded', 'rebased']) {
      setState(ID, [LIVE]);
      bodies = { sync: { ok: true, action, newSha: 'abcdef012345' } };
      await syncWorktree();
    }
    expect(confirms).toHaveLength(0);
    expect(posts('/rebase-prompt')).toHaveLength(0);
  });

  it("a refused dispatch surfaces the server's reason instead of claiming success", async () => {
    setState(ID, [LIVE]);
    bodies = { sync: blocked, rebasePrompt: { ok: false, code: 'SESSION_NOT_LIVE', reason: 'instance is not running' } };
    await syncWorktree();
    expect(posts('/rebase-prompt')).toHaveLength(1);
    expect(toastText()).toMatch(/Cannot ask the agent to rebase/);
    expect(toastText()).toMatch(/instance is not running/);
    expect(toastText()).not.toMatch(/Rebase prompt sent/);
  });
});

describe('targeted worktree sync', () => {
  it("POSTs the worktree route, never the active instance's, and returns the result", async () => {
    setState('other', [inst('other', 'wt-b')]);
    bodies = { sync: { ok: true, action: 'fast-forwarded', newSha: 'abcdef0123456789' } };
    const result = await syncWorktree(TARGET);
    expect(calls).toEqual([{ url: '/api/projects/demo/worktrees/wt-a/sync', method: 'POST' }]);
    expect(result?.action).toBe('fast-forwarded');
    expect(controller.refreshProjects).toHaveBeenCalledTimes(1);
  });

  it('encodes the project and worktree names', async () => {
    bodies = { sync: { ok: true, action: 'already-in-sync' } };
    await syncWorktree({ project: 'my proj', worktree: 'a/b' });
    expect(calls[0].url).toBe('/api/projects/my%20proj/worktrees/a%2Fb/sync');
  });

  it('an untargeted sync POSTs the active instance route; with no active session it sends nothing', async () => {
    setState('act', [inst('act', 'wt-a')]);
    bodies = { sync: { ok: true, action: 'already-in-sync' } };
    await syncWorktree();
    expect(calls).toEqual([{ url: '/api/instances/act/sync', method: 'POST' }]);
    calls = [];
    setState(null, []);
    expect(await syncWorktree()).toBeNull();
    expect(calls).toEqual([]);
  });

  it('a blocked sync asks the live session on THAT worktree, not the active one', async () => {
    setState('A', [inst('A', 'wt-b'), inst('B', 'wt-a')]);
    bodies = { sync: BLOCKED, rebasePrompt: SENT };
    await syncWorktree(TARGET);
    expect(confirms).toHaveLength(1);
    expect(confirms[0]).toMatch(/title B/);
    expect(confirms[0]).not.toMatch(/title A/);
    expect(posts('/rebase-prompt').map((c) => c.url)).toEqual(['/api/instances/B/rebase-prompt']);
  });

  it('prefers the active session on the worktree, then a live one, over a dead one', async () => {
    const dead = inst('dead', 'wt-a', { status: 'exited' });
    const live = inst('live', 'wt-a');
    const active = inst('active', 'wt-a');
    for (const [activeId, list, want] of [['active', [dead, live, active], 'active'], [null, [dead, live], 'live']] as const) {
      calls = [];
      setState(activeId, [...list]);
      bodies = { sync: BLOCKED, rebasePrompt: SENT };
      await syncWorktree(TARGET);
      expect(posts('/rebase-prompt')[0]?.url).toBe(`/api/instances/${want}/rebase-prompt`);
    }
  });

  it('a crashed or exited active session does not shadow a live one; only dead ones are told', async () => {
    for (const status of ['crashed', 'exited']) {
      calls = []; confirms.length = 0; toasts.length = 0;
      setState('dead', [inst('dead', 'wt-a', { status }), inst('live', 'wt-a')]);
      bodies = { sync: BLOCKED, rebasePrompt: SENT };
      await syncWorktree(TARGET);
      expect(confirms[0]).toMatch(/title live/);
      expect(posts('/rebase-prompt')[0]?.url).toBe('/api/instances/live/rebase-prompt');
    }
    calls = []; confirms.length = 0; toasts.length = 0;
    setState('dead', [inst('dead', 'wt-a', { status: 'crashed' })]);
    await syncWorktree(TARGET);
    expect(confirms).toHaveLength(0);
    expect(toastText()).toMatch(/No agent is running here/);
  });

  it('with no session on the worktree it tells instead of asking', async () => {
    setState('A', [inst('A', 'wt-b'), inst('P', null), { ...inst('Q', 'wt-a'), project: 'elsewhere' }]);
    bodies = { sync: BLOCKED, rebasePrompt: SENT };
    await syncWorktree(TARGET);
    expect(confirms).toHaveLength(0);
    expect(posts('/rebase-prompt')).toHaveLength(0);
    expect(toastText()).toMatch(/No agent is running here/);
  });

  it('a refused sync reports the reason, returns the refusal and does not refresh', async () => {
    bodies = { sync: { ok: false, reason: 'parent is dirty' } };
    const result = await syncWorktree(TARGET);
    expect(toastText()).toMatch(/Cannot sync\nparent is dirty/);
    expect(result?.ok).toBe(false);
    expect(controller.refreshProjects).not.toHaveBeenCalled();
  });

  it('a refresh failure keeps the result and still offers the rebase prompt', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const boom = new Error('boom');
    refreshProjectsError.value = boom;
    bodies = { sync: { ok: true, action: 'fast-forwarded', newSha: '0123456789abcdef' } };
    expect(await syncWorktree(TARGET)).toEqual(bodies.sync);
    expect(toastText()).not.toMatch(/failed/i);
    setState(null, [inst('B', 'wt-a')]);
    bodies = { sync: BLOCKED, rebasePrompt: SENT };
    await syncWorktree(TARGET);
    expect(confirms).toHaveLength(1);
    expect(posts('/rebase-prompt')).toHaveLength(1);
    expect(warn.mock.calls).toEqual([['refreshProjects after worktree op failed:', boom], ['refreshProjects after worktree op failed:', boom]]);
  });
});

describe('merge and lock', () => {
  it('merge confirms, POSTs, reports the new sha, refreshes and returns the result', async () => {
    bodies = { merge: { ok: true, newSha: '0123456789abcdef0123' } };
    const result = await mergeWorktree(TARGET);
    expect(confirms).toHaveLength(1);
    expect(calls).toEqual([{ url: '/api/projects/demo/worktrees/wt-a/merge', method: 'POST' }]);
    expect(toastText()).toMatch(/0123456789ab/);
    expect(controller.refreshProjects).toHaveBeenCalledTimes(1);
    expect(result).toEqual(bodies.merge);
  });

  it('declining the merge sends nothing and returns null', async () => {
    confirmAnswer.value = false;
    expect(await mergeWorktree(TARGET)).toBeNull();
    expect(calls).toEqual([]);
  });

  it("a refused merge reports the server's reason without refreshing", async () => {
    bodies = { merge: { ok: false, reason: 'worktree is behind main — click Sync first' } };
    const result = await mergeWorktree(TARGET);
    expect(toastText()).toMatch(/Cannot merge\nworktree is behind main — click Sync first/);
    expect(result?.ok).toBe(false);
    expect(controller.refreshProjects).not.toHaveBeenCalled();
  });

  it('a refresh failure after a merge keeps the result', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const boom = new Error('boom');
    refreshProjectsError.value = boom;
    bodies = { merge: { ok: true, newSha: '0123456789abcdef' } };
    expect(await mergeWorktree(TARGET)).toEqual(bodies.merge);
    expect(toastText()).not.toMatch(/failed/i);
    expect(warn).toHaveBeenCalledExactlyOnceWith('refreshProjects after worktree op failed:', boom);
  });

  it('merge and lock encode names', async () => {
    bodies = { merge: { ok: true, newSha: 'abcdef0123456789' }, lock: { ok: true, locked: true } };
    await mergeWorktree({ project: 'my proj#1', worktree: 'a/b c' });
    await setWorktreeLock({ project: 'my proj#1', worktree: 'a/b c' }, true);
    expect(calls.map((c) => c.url)).toEqual([
      '/api/projects/my%20proj%231/worktrees/a%2Fb%20c/merge',
      '/api/projects/my%20proj%231/worktrees/a%2Fb%20c/lock',
    ]);
  });

  it('lock PUTs {locked}, refreshes and returns the result, asking nothing', async () => {
    for (const locked of [true, false]) {
      calls = [];
      bodies = { lock: { ok: true, worktree: 'wt-a', locked } };
      expect(await setWorktreeLock(TARGET, locked)).toEqual(bodies.lock);
      expect(calls).toEqual([{ url: '/api/projects/demo/worktrees/wt-a/lock', method: 'PUT', body: { locked } }]);
    }
    expect(confirms).toEqual([]);
    expect(toasts).toEqual([]);
  });

  it('a refused lock reports the reason and returns the refusal', async () => {
    bodies = { lock: { ok: false, reason: 'nope' } };
    const result = await setWorktreeLock(TARGET, true);
    expect(toastText()).toMatch(/Cannot change the lock\nnope/);
    expect(result?.ok).toBe(false);
    expect(controller.refreshProjects).not.toHaveBeenCalled();
  });
});

describe('removing a worktree', () => {
  it('the × asks first; declining sends nothing; accepting DELETEs that worktree and refreshes both lists', async () => {
    vi.mocked(controller.refreshInstances).mockClear();
    confirmAnswer.value = false;
    await removeWorktree('demo', 'wt-a');
    expect(calls).toEqual([]);
    expect(confirms[0].startsWith('Remove worktree wt-a?')).toBe(true);

    confirmAnswer.value = true;
    await removeWorktree('demo', 'wt-a');
    expect(calls).toEqual([{ url: '/api/projects/demo/worktrees/wt-a', method: 'DELETE' }]);
    expect(controller.refreshProjects).toHaveBeenCalledTimes(1);
    expect(controller.refreshInstances).toHaveBeenCalledTimes(1);
  });

  it('a 409 offers force-remove with the server\'s reason; accepting retries with ?force=1, declining stops there', async () => {
    const stub = (onRefusal: () => void) => {
      let refused = false;
      vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
        calls.push({ url, method: init.method });
        if (init.method === 'DELETE' && !refused) {
          refused = true;
          onRefusal();
          return { ok: false, status: 409, json: async () => ({ error: 'wt-a has uncommitted changes' }) };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      }));
    };

    vi.mocked(controller.refreshInstances).mockClear();
    stub(() => {});
    await removeWorktree('demo', 'wt-a');
    expect(confirms[1]).toBe('Force remove?\nwt-a has uncommitted changes');
    expect(calls.map((c) => c.url)).toEqual(['/api/projects/demo/worktrees/wt-a', '/api/projects/demo/worktrees/wt-a?force=1']);
    expect(controller.refreshProjects).toHaveBeenCalledTimes(1);

    calls = [];
    confirms.length = 0;
    toasts.length = 0;
    vi.mocked(controller.refreshProjects).mockClear();
    vi.mocked(controller.refreshInstances).mockClear();
    stub(() => { confirmAnswer.value = false; });
    await removeWorktree('demo', 'wt-a');
    expect(confirms).toHaveLength(2);
    expect(calls).toEqual([{ url: '/api/projects/demo/worktrees/wt-a', method: 'DELETE' }]);
    expect(controller.refreshProjects).not.toHaveBeenCalled();
    expect(controller.refreshInstances).not.toHaveBeenCalled();
    expect(toasts).toEqual([]);
  });

  it('a PRE_DELETE_HOOK_FAILED 409 offers no force retry: one DELETE, one error toast carrying the hook report', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ url, method: init.method });
      return {
        ok: false, status: 409,
        json: async () => ({
          error: "worktree 'wt-a' was not deleted: its pre-delete hook exited 3.",
          code: 'PRE_DELETE_HOOK_FAILED',
          preWorktreeDelete: { ran: true, source: 'in-tree', exitCode: 3, durationMs: 12, output: 'unlink failed: node_modules' },
        }),
      };
    }));
    vi.mocked(controller.refreshProjects).mockClear();
    await removeWorktree('demo', 'wt-a');
    expect(calls).toEqual([{ url: '/api/projects/demo/worktrees/wt-a', method: 'DELETE' }]);
    expect(confirms).toHaveLength(1);
    expect(confirms.some((c) => c.startsWith('Force remove?'))).toBe(false);
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatch(/exited 3/);
    expect(toasts[0]).toMatch(/exit 3 \(12ms\)/);
    expect(toasts[0]).toMatch(/unlink failed: node_modules/);
    expect(controller.refreshProjects).not.toHaveBeenCalled();
  });

  it('a CHECKOUT_NOT_A_DIRECTORY 409 offers no force retry either: one DELETE, one error toast with the reason', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ url, method: init.method });
      return {
        ok: false, status: 409,
        json: async () => ({ error: "worktree 'wt-a' was not deleted: its checkout path /x is a file, not a directory", code: 'CHECKOUT_NOT_A_DIRECTORY' }),
      };
    }));
    vi.mocked(controller.refreshProjects).mockClear();
    await removeWorktree('demo', 'wt-a');
    expect(calls).toEqual([{ url: '/api/projects/demo/worktrees/wt-a', method: 'DELETE' }]);
    expect(confirms).toHaveLength(1);
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatch(/is a file, not a directory/);
    expect(controller.refreshProjects).not.toHaveBeenCalled();
  });
});

// The post-merge hook's report rides on a landed merge: it is named in the
// success toast, and a hook that did not do its job adds a warning carrying the
// output's tail. The merge itself is reported as landed whatever the hook did.
describe('the post-merge hook report on a merge', () => {
  const merged = (postWorktreeMerge: Record<string, unknown>) => ({ ok: true, newSha: '0123456789abcdef', postWorktreeMerge });
  const titles = () => toasts.map((t) => t.split('\n')[0]);

  it('a hook that exited 0 shows one success toast naming the hook, and no warning', async () => {
    bodies = { merge: merged({ ran: true, source: 'in-tree', exitCode: 0, durationMs: 40, output: 'built' }) };
    await mergeWorktree(TARGET);
    expect(titles()).toEqual(['Merged into parent']);
    expect(toasts[0]).toMatch(/Post-merge hook: exit 0 \(40ms\)/);
  });

  it.each([
    ['a non-zero exit', { ran: true, exitCode: 1, durationMs: 5, output: 'line 1\nvite build failed' }, 'Post-merge hook failed', /exit 1[\s\S]*vite build failed/],
    ['a timeout', { ran: true, exitCode: null, timedOut: true, durationMs: 100, output: 'building…' }, 'Post-merge hook failed', /timed out[\s\S]*building…/],
    ['a hook that could not start', { ran: true, exitCode: null, error: true, output: 'spawn bash ENOENT' }, 'Post-merge hook failed', /failed to start[\s\S]*spawn bash ENOENT/],
    ['an error before it ran', { ran: false, error: true, output: 'stat failed' }, 'Post-merge hook failed', /failed[\s\S]*stat failed/],
    ['a store hook refused on a remote project', { ran: false, source: 'store', skipped: 'STORE_HOOK_LOCAL_ONLY' }, 'Post-merge hook not run', /store hook runs only on this machine/],
  ])('%s adds a warning after the success toast', async (_name, hook, title, body) => {
    bodies = { merge: merged(hook) };
    const result = await mergeWorktree(TARGET);
    expect(result?.ok).toBe(true);
    expect(titles()).toEqual(['Merged into parent', title]);
    expect(toasts[1]).toMatch(body);
  });

  it('the warning quotes only the tail of a long output', async () => {
    const output = Array.from({ length: 40 }, (_, i) => `out-${i}`).join('\n');
    bodies = { merge: merged({ ran: true, exitCode: 2, output }) };
    await mergeWorktree(TARGET);
    expect(toasts[1]).toMatch(/out-39/);
    expect(toasts[1]).not.toMatch(/out-0\b/);
  });

  it('a disabled hook is named in the success toast without a warning', async () => {
    bodies = { merge: merged({ ran: false, skipped: 'disabled' }) };
    await mergeWorktree(TARGET);
    expect(titles()).toEqual(['Merged into parent']);
    expect(toasts[0]).toMatch(/Post-merge hook: disabled/);
  });

  it('no hook (ran:false, nothing skipped) adds nothing to the success toast', async () => {
    bodies = { merge: merged({ ran: false }) };
    await mergeWorktree(TARGET);
    expect(titles()).toEqual(['Merged into parent']);
    expect(toasts[0]).not.toMatch(/hook/i);
  });
});
