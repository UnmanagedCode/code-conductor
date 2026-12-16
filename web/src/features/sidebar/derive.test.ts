// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  filterOptions, filterProjects, filterShows, groupProjects, hasHandSession, isRunningDot, mergeLive, placeParts, revealTarget,
  projectOpenOf, rollupOf, rollupTitle, sessionsTotal, topicParts, topicReveal,
} from './derive';
import { deriveConductors } from '@shared/conductors';

/** No topics, on All: the topic scope never hides anything. */
const NO_TOPICS = { topics: { topics: [], members: {} }, scope: 'all' };
import { sessionLabel } from '@shared/promptPreview';

const inst = (o: Record<string, any>) => ({ id: o.id ?? `i-${o.sessionId}`, status: 'idle', mode: 'plan', ...o }) as any;

describe('mergeLive', () => {
  it('overlays a live instance onto its disk row and adds a synthetic row for one not on disk yet, newest first', () => {
    const rows = mergeLive(
      [{ sessionId: 'a', lastActivity: 10, title: 'old', persistent: true }, { sessionId: 'b', lastActivity: 30, persistent: true }],
      [inst({ sessionId: 'a', id: 'ia', title: 'renamed', status: 'turn' }), inst({ sessionId: 'c', id: 'ic', createdAt: 20, persistent: true })],
    );
    expect(rows.map((r) => r.sessionId)).toEqual(['b', 'c', 'a']);
    expect(rows[2]).toMatchObject({ instanceId: 'ia', instanceStatus: 'turn', title: 'renamed', instancePersistent: false });
    expect(rows[1]).toMatchObject({ synthetic: true, instancePersistent: true });
    expect(rows[0]).toMatchObject({ instancePersistent: true });
  });

  it('sorts a synthetic row with no activity yet first, ahead of every dated row, whatever the rows\' kinds', () => {
    // Invariant: one list per place, newest first: a fresh live session not on disk sorts as the newest, and persistent,
    // conducted and normal rows interleave by activity alone.
    const rows = mergeLive(
      [{ sessionId: 'p', lastActivity: 30, persistent: true }, { sessionId: 'c', lastActivity: 20, conducted: true }, { sessionId: 'n', lastActivity: 25 }],
      [inst({ sessionId: 'fresh', createdAt: undefined })],
    );
    expect(rows.map((r) => r.sessionId)).toEqual(['fresh', 'p', 'n', 'c']);
  });

  it('skips an instance with no session yet: it adds no row and overlays none', () => {
    // Invariant: a row exists per sessionId; an instance still spawning (sessionId null) is not one, and does not touch a disk row.
    const rows = mergeLive(
      [{ sessionId: 'a', lastActivity: 10 }],
      [inst({ sessionId: null, id: 'ispawn', status: 'spawning', createdAt: 50 }), inst({ sessionId: 'c', id: 'ic', createdAt: 20 })],
    );
    expect(rows.map((r) => r.sessionId)).toEqual(['c', 'a']);
    expect(rows.some((r) => r.instanceId === 'ispawn')).toBe(false);
    expect(rows[1].instanceId).toBeUndefined();
  });

  it('labels a row by title, then first prompt, then id prefix (or "(new session)" for a fresh live one)', () => {
    expect(sessionLabel({ sessionId: 'abcdef123', title: ' T ', firstPrompt: 'p' })).toBe('T');
    expect(sessionLabel({ sessionId: 'abcdef123', firstPrompt: 'hello   world' })).toBe('hello world');
    expect(sessionLabel({ sessionId: 'abcdef123' })).toBe('abcdef12…');
    expect(sessionLabel({ sessionId: 'abcdef123', synthetic: true })).toBe('(new session)');
  });
});

describe('rollupOf', () => {
  it('counts a running dot as running, never a merely live instance', () => {
    // Invariant: "running" counts running dots (turn / running), never live ones: a live idle, worker-waiting or spawning
    // instance counts 0, as does a dead one.
    const r = rollupOf([
      inst({ sessionId: 'a', status: 'turn' }),
      inst({ sessionId: 'b', status: 'idle', displayStatus: 'running' }),
      inst({ sessionId: 'c', status: 'idle' }),
      inst({ sessionId: 'd', status: 'idle', awaitingWake: true }),
      inst({ sessionId: 'e', status: 'spawning' }),
      inst({ sessionId: 'f', status: 'exited' }),
    ], 9);
    expect(r).toEqual({ total: 9, running: 2, waiting: 0 });
    expect(isRunningDot('running')).toBe(true);
    expect(isRunningDot('idle')).toBe(false);
  });
  it('counts waiting only for a live instance that needs you, and never also as running', () => {
    // Invariant: waiting = live needsYou; a dead instance with a stale ask is not waiting.
    const r = rollupOf([
      inst({ sessionId: 'a', status: 'idle', awaitingUser: 'plan' }),
      inst({ sessionId: 'b', status: 'turn', awaitingUser: 'question' }),
      inst({ sessionId: 'c', status: 'exited', awaitingUser: 'plan' }),
    ], 3);
    expect(r).toEqual({ total: 3, running: 0, waiting: 2 });
  });
});

describe('roll-up parts', () => {
  it('omit zero parts and keep their order: places N · running · waiting, topics waiting · running', () => {
    // Invariant: zero parts are omitted; a place reads "N · R running · W waiting", a topic "W waiting · R running".
    const text = (parts: { text: string }[]) => parts.map((p) => p.text).join(' · ');
    expect(text(placeParts({ total: 7, running: 3, waiting: 0 }))).toBe('7 · 3 running');
    expect(text(placeParts({ total: 7, running: 3, waiting: 1 }))).toBe('7 · 3 running · 1 waiting');
    expect(text(placeParts({ total: 0, running: 0, waiting: 0 }))).toBe('');
    expect(text(topicParts({ waiting: 0, running: 1 }))).toBe('1 running');
    expect(text(topicParts({ waiting: 1, running: 1 }))).toBe('1 waiting · 1 running');
    expect(text(topicParts({ waiting: 0, running: 0 }))).toBe('');
  });
  it('a place roll-up title spells out every non-zero count, idle included', () => {
    expect(rollupTitle({ total: 7, running: 3, waiting: 1 })).toBe('7 sessions: 3 running, 1 waiting, 3 idle');
    expect(rollupTitle({ total: 1, running: 1, waiting: 0 })).toBe('1 session: 1 running');
  });
});

describe('sessionsTotal / hasHandSession', () => {
  it('adds live sessions the cached disk list does not know yet', () => {
    const cache = new Map([['p', [{ sessionId: 'a' }]]]);
    const live = [inst({ sessionId: 'a' }), inst({ sessionId: 'b' })];
    expect(sessionsTotal({ key: 'p', liveInstances: live, summary: { count: 1 } }, cache)).toBe(2);
    expect(sessionsTotal({ key: 'q', liveInstances: live, summary: { count: 3 } }, cache)).toBe(5);
    expect(sessionsTotal({ key: 'q', liveInstances: [], summary: { count: 0 } }, cache)).toBe(0);
  });
  it('a place has a hand session from its disk handCount or a live non-conducted instance', () => {
    expect(hasHandSession({ liveInstances: [], summary: { handCount: 1 } })).toBe(true);
    expect(hasHandSession({ liveInstances: [inst({ sessionId: 'a', conducted: true })], summary: { handCount: 0 } })).toBe(false);
    expect(hasHandSession({ liveInstances: [inst({ sessionId: 'a' })], summary: null })).toBe(true);
  });
});

describe('groupProjects', () => {
  const projects = [
    { name: 'b', workspace: 'Zed' }, { name: 'a', workspace: 'Acme' }, { name: 'loose', workspace: null },
  ] as any[];
  it('sorts workspaces, keeps empty registered ones, and lists unassigned projects after', () => {
    const { groups, unassigned } = groupProjects({ projects, workspaces: ['Empty'], visible: () => true, filtering: false });
    expect(groups.map((g) => [g.workspace, g.count])).toEqual([['Acme', 1], ['Empty', 0], ['Zed', 1]]);
    expect(unassigned.map((p) => p.name)).toEqual(['loose']);
  });
  it('under a filter drops workspaces with no visible member but keeps their unfiltered count', () => {
    const { groups } = groupProjects({ projects, workspaces: ['Empty'], visible: (p) => p.name === 'a', filtering: true });
    expect(groups.map((g) => [g.workspace, g.members.length, g.count])).toEqual([['Acme', 1, 1]]);
  });
});

describe('filter', () => {
  const instances = [
    inst({ sessionId: 'cond', project: '.conduct', id: 'c1', title: 'Big refactor' }),
    inst({ sessionId: 'w1', project: 'api', rootSessionId: 'cond', conducted: true }),
    inst({ sessionId: 'hand-owner', project: 'api' }),
    inst({ sessionId: 'w2', project: 'api', rootSessionId: 'hand-owner', conducted: true }),
  ];
  const conductors = deriveConductors({ conductRows: [], instances });
  it('offers All, Hand-spawned, each conductor with a chip (by title), then other live owners', () => {
    const opts = filterOptions({ conductors, instances, spawns: {}, registered: new Set(['api']) });
    expect(opts.map((o) => o.value)).toEqual(['', 'hand', 'cond', 'hand-owner']);
    expect(opts[2].label).toBe('Big refactor');
  });
  it('a selected owner shows only its rows; Hand-spawned shows only non-conducted rows', () => {
    expect(filterShows('cond', instances[1])).toBe(true);
    expect(filterShows('cond', instances[3])).toBe(false);
    expect(filterShows('hand', instances[1])).toBe(false);
    expect(filterShows('hand', instances[2])).toBe(true);
    expect(filterShows('', instances[1])).toBe(true);
  });
});

describe('filterProjects', () => {
  it('a conductor filter lists its chip projects and every project it is the root owner of, spawn history or not', () => {
    // Invariant: the filter's project set is the owner's chip projects (direct workers, registered spawn history) unioned with the projects of the live instances whose root owner it is; another owner's and a hand session's projects stay out.
    const instances = [
      inst({ sessionId: 'L', project: '.conduct' }),
      inst({ sessionId: 'SL', project: '.conduct', conducted: true, rootSessionId: 'L' }),
      inst({ sessionId: 'LW', project: 'alpha', conducted: true, rootSessionId: 'L' }),
      inst({ sessionId: 'SW', project: 'beta', conducted: true, rootSessionId: 'L', callerInstanceId: 'i-SL' }),
      inst({ sessionId: 'OW', project: 'other', conducted: true, rootSessionId: 'O' }),
      inst({ sessionId: 'HS', project: 'hand' }),
    ];
    const spawns = { L: [{ project: 'idle', lastSpawnAt: '2026-01-01T00:00:00Z', worktrees: [] }] };
    expect([...filterProjects('L', instances, spawns, new Set(['alpha', 'beta', 'idle']))].sort()).toEqual(['.conduct', 'alpha', 'beta', 'idle']);
    expect([...filterProjects('L', instances, {}, new Set())].sort()).toEqual(['.conduct', 'alpha', 'beta']);
    expect([...filterProjects('SL', instances, {}, new Set())]).toEqual(['beta']);
  });
});

describe('revealTarget', () => {
  const projects = [{ name: 'api', workspace: 'Acme', worktrees: [] }] as any[];
  it('opens the workspace, the project and worktree rows, the owning conductor and its tree\'s rows on the path', () => {
    // Invariant: reveal re-opens every fold on the path, in both lenses: the Projects-lens rows by name and place key,
    // the Conductors-lens rows under the holder.
    const w = inst({ sessionId: 'w', project: 'api', worktree: { worktreeName: 'wt1' }, rootSessionId: 'cond', conducted: true });
    const conductors = deriveConductors({ conductRows: [], instances: [inst({ sessionId: 'cond', project: '.conduct' }), w] });
    const t = revealTarget({ ...NO_TOPICS, inst: w, instances: [w], projects, conductors, filter: '' });
    expect(t).toMatchObject({ workspace: 'Acme', projectRow: 'api', worktreeRow: 'api:wt1', treeRows: ['cond|api', 'cond|api:wt1'], conductor: 'cond', leads: [], inactive: null, filter: null });
  });
  it('opens Inactive for a worker of a dead conductor; a selected conductor opens no bubble', () => {
    const c = inst({ sessionId: 'cond', project: '.conduct', status: 'exited' });
    const w = inst({ sessionId: 'w', project: 'api', rootSessionId: 'cond', conducted: true });
    const instances = [c, w];
    const conductors = deriveConductors({ conductRows: [], instances });
    expect(revealTarget({ ...NO_TOPICS, inst: w, instances, projects, conductors, filter: '' })).toMatchObject({ conductor: 'cond', inactive: 'other' });
    expect(revealTarget({ ...NO_TOPICS, inst: c, instances, projects, conductors, filter: '' })).toMatchObject({ conductor: null, inactive: 'other', projectRow: null, treeRows: [] });
  });
  it('an inactive conductor filed in a topic opens that topic\'s Inactive group; a parked one opens Parked, never Inactive', () => {
    // Invariant: RevealTarget.inactive names the conductor's own topic section, and is null for a parked or a live conductor.
    const T = { id: 't_tttt', name: 'T', color: 'blue' };
    const c = inst({ sessionId: 'cond', project: '.conduct', status: 'exited' });
    const p = inst({ sessionId: 'park', project: '.conduct', status: 'exited' });
    const l = inst({ sessionId: 'live', project: '.conduct' });
    const instances = [c, p, l];
    const conductors = deriveConductors({ conductRows: [], instances });
    const topics = { topics: [T], members: { cond: { topic: T.id, parked: false }, park: { topic: T.id, parked: true }, live: { topic: T.id, parked: false } } };
    const at = { topics, scope: 'all', instances, projects, conductors, filter: '' as const };
    expect(revealTarget({ ...at, inst: c })).toMatchObject({ topicSection: T.id, inactive: T.id, parked: null });
    expect(revealTarget({ ...at, inst: p })).toMatchObject({ topicSection: T.id, inactive: null, parked: T.id });
    expect(revealTarget({ ...at, inst: l })).toMatchObject({ topicSection: T.id, inactive: null, parked: null });
    expect(topicReveal('cond', topics, 'all', true)).toMatchObject({ inactive: T.id, parked: null });
    expect(topicReveal('park', topics, 'all', true)).toMatchObject({ inactive: null, parked: T.id });
    expect(topicReveal('cond', topics, 'all', false).inactive).toBeNull();
  });
  it('selecting a section lead expands its lead\'s tree; a top-level conductor opens no bubble', () => {
    // Invariant: a conducted .conduct session reveals as a worker of its lead; a non-conducted one is a conductor and reveals nothing.
    const L = inst({ sessionId: 'L', project: '.conduct' });
    const H = inst({ sessionId: 'H', project: '.conduct', conducted: false, rootSessionId: null });
    const SL = inst({ sessionId: 'SL', project: '.conduct', conducted: true, rootSessionId: 'L' });
    const instances = [L, SL, H];
    const conductors = deriveConductors({ conductRows: [], instances });
    expect(revealTarget({ ...NO_TOPICS, inst: SL, instances, projects, conductors, filter: '' })).toMatchObject({ conductor: 'L', inactive: null, projectRow: null, treeRows: [], workspace: null, filter: null });
    expect(revealTarget({ ...NO_TOPICS, inst: L, instances, projects, conductors, filter: '' }).conductor).toBeNull();
    expect(revealTarget({ ...NO_TOPICS, inst: H, instances, projects, conductors, filter: '' }).conductor).toBeNull();
  });
  it('a section lead\'s worker reveals its section lead as well as its lead', () => {
    // Invariant: a worker whose live direct owner differs from its root owner names that owner in leads; the root stays the conductor, and a worker owned directly by its lead (or the section lead itself) names none.
    const L = inst({ sessionId: 'L', project: '.conduct' });
    const SL = inst({ sessionId: 'SL', project: '.conduct', conducted: true, rootSessionId: 'L' });
    const LW = inst({ sessionId: 'LW', project: 'api', conducted: true, rootSessionId: 'L' });
    const SW = inst({ sessionId: 'SW', project: 'api', conducted: true, rootSessionId: 'L', callerInstanceId: 'i-SL' });
    const instances = [L, SL, LW, SW];
    const conductors = deriveConductors({ conductRows: [], instances });
    expect(revealTarget({ ...NO_TOPICS, inst: SW, instances, projects, conductors, filter: '' })).toMatchObject({ conductor: 'L', leads: ['SL'], treeRows: ['SL|api'] });
    expect(revealTarget({ ...NO_TOPICS, inst: LW, instances, projects, conductors, filter: '' })).toMatchObject({ conductor: 'L', leads: [], treeRows: ['L|api'] });
    expect(revealTarget({ ...NO_TOPICS, inst: SL, instances, projects, conductors, filter: '' })).toMatchObject({ conductor: 'L', leads: [] });
  });
  it('a worker three leads deep names every lead on its chain, root-first, and its tree rows under the innermost', () => {
    // Invariant: reveal opens every fold on the path, so every live section lead between the selection and its root conductor is named, each nesting in the one before; a lead itself names only the leads above it.
    const L = inst({ sessionId: 'L', project: '.conduct' });
    const L1 = inst({ sessionId: 'L1', project: '.conduct', conducted: true, rootSessionId: 'L' });
    const L2 = inst({ sessionId: 'L2', project: '.conduct', conducted: true, rootSessionId: 'L', callerInstanceId: 'i-L1' });
    const L3 = inst({ sessionId: 'L3', project: '.conduct', conducted: true, rootSessionId: 'L', callerInstanceId: 'i-L2' });
    const W = inst({ sessionId: 'W', project: 'api', conducted: true, rootSessionId: 'L', callerInstanceId: 'i-L3' });
    const instances = [L, L1, L2, L3, W];
    const conductors = deriveConductors({ conductRows: [], instances });
    expect(revealTarget({ ...NO_TOPICS, inst: W, instances, projects, conductors, filter: '' })).toMatchObject({ conductor: 'L', leads: ['L1', 'L2', 'L3'], treeRows: ['L3|api'] });
    expect(revealTarget({ ...NO_TOPICS, inst: L3, instances, projects, conductors, filter: '' })).toMatchObject({ conductor: 'L', leads: ['L1', 'L2'] });
  });
  it('switches a filter that hides the row: to the owner, Hand-spawned, or All', () => {
    const conductors = { live: [], inactive: [] };
    const owned = inst({ sessionId: 'w', project: 'api', rootSessionId: 'cond', conducted: true });
    const hand = inst({ sessionId: 'h', project: 'api' });
    const orphan = inst({ sessionId: 'o', project: 'api', conducted: true });
    const instances = [owned, hand, orphan];
    expect(revealTarget({ ...NO_TOPICS, inst: owned, instances, projects, conductors, filter: 'hand' }).filter).toBe('cond');
    expect(revealTarget({ ...NO_TOPICS, inst: hand, instances, projects, conductors, filter: 'cond' }).filter).toBe('hand');
    expect(revealTarget({ ...NO_TOPICS, inst: orphan, instances, projects, conductors, filter: 'hand' }).filter).toBe('');
    expect(revealTarget({ ...NO_TOPICS, inst: hand, instances, projects, conductors, filter: 'hand' }).filter).toBe(null);
  });
});

describe('projectOpenOf', () => {
  // Invariant: with no explicit choice a project row is open exactly when it has a worktree or a session.
  it('follows has-content when the user has not toggled the row', () => {
    expect(projectOpenOf({ opened: false, collapsed: false, hasContent: true })).toBe(true);
    expect(projectOpenOf({ opened: false, collapsed: false, hasContent: false })).toBe(false);
  });
  // Invariant: the user's explicit choice beats the default in both directions.
  it('an explicit open or close wins over has-content', () => {
    expect(projectOpenOf({ opened: true, collapsed: false, hasContent: false })).toBe(true);
    expect(projectOpenOf({ opened: false, collapsed: true, hasContent: true })).toBe(false);
  });
});
