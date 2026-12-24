import * as React from 'react';
import { ChevronRightIcon, FoldersIcon, LayersIcon, LoaderCircleIcon, PencilIcon, ServerOffIcon } from 'lucide-react';
import { appStore } from '@/state/app';
import { useSignal, useStore } from '@/state/createStore';
import { inProjectsScope, useProjectsScope } from '@/state/embed';
import { stageText, worktreeOwnership } from '@shared/conductors';
import { cn } from '@/lib/utils';
import type { Instance, Project, Worktree } from '@/state/types';
import { openWorkspaceDialog } from '@/features/dialogs/api';
import { Button } from '@/components/ui/button';
import {
  addRollups, chipsOf, filterOwner, filterProjects, groupProjects, mergeLive, placeKeyOf, projectHasContent, projectOpenOf, rollupOf, scopeSessionRows, scopeShowsMain,
  scopeShowsProject, scopeWorktrees, sessionsTotal, type Rollup, type ScopeCtx, type SessionItem,
} from './derive';
import {
  ensureSessions, sessionsCache, sessionsError, sessionsSignal, sessionsStatus, setOtherProjectsOpen, setProjectOpen, setWorkspaceOpen, setWorktreeOpen,
  useSidebarUi,
} from './state';
import { IconAction, ProjectRow, REVEAL, SessionRow, WorktreeHead } from './rows';
import { Chevron, NoteRow, PlaceRollUp, TreeKids, type TreeKid } from './tree';
import { Highlight } from './Highlight';
import { heldRowsOf, searchCovers, useSearchPending, useSearchVersion } from './sessionSearch';
import { searchTree, tokensOf, type TreeMatch } from './textFilter';
import { clearQuery, toggleForced, useTextFilter } from './textFilterState';
import { ProjectMenu } from './ProjectMenu';
import { WorktreeMenu } from './WorktreeMenu';
import type { SidebarModel } from './useSidebarModel';

type Ctx = { m: SidebarModel; ui: ReturnType<typeof useSidebarUi>; tf: TextFilter };

/** The text filter as the tree reads it: inactive, or the classification of the tree plus the rows each narrowed place keeps. */
type TextFilter = {
  active: boolean;
  query: string;
  tokens: string[];
  match: TreeMatch | null;
  /** Narrowed place key → its matching rows. A place absent here shows all its rows. */
  hits: Map<string, SessionItem[]>;
  collapsed: string[];
};

const scopeOf = (m: SidebarModel, ui: { filter: string }): ScopeCtx => ({ filter: ui.filter, owners: m.owners, byWorktree: m.byWorktree });

/** The scope-visible, non-archived rows of a place, from the cache or what the search holds, with live instances overlaid. */
function placeRows(m: SidebarModel, filter: string, project: string, worktree: string | null): SessionItem[] {
  const key = placeKeyOf(project, worktree);
  const live = (worktree ? m.byWorktree.get(key) : m.directByProject.get(project)) ?? [];
  return scopeSessionRows(mergeLive(sessionsCache.get(key) ?? heldRowsOf(key) ?? [], live), filter).filter((s) => !s.archived);
}

function useProjectsTextFilter(m: SidebarModel, ui: { filter: string }): TextFilter {
  const { query, collapsed } = useTextFilter();
  const version = useSearchVersion();
  const tokens = React.useMemo(() => tokensOf(query), [query]);
  return React.useMemo(() => {
    if (tokens.length === 0) return { active: false, query, tokens, match: null, hits: new Map(), collapsed };
    const scope = scopeOf(m, ui);
    const owner = filterOwner(ui.filter);
    const ownedProjects = owner ? filterProjects(owner, m.instances, m.spawns, m.registered) : new Set<string>();
    const directOf = (p: Project) => m.directByProject.get(p.name) ?? [];
    const worktreesOf = (p: Project): Worktree[] => (Array.isArray(p.worktrees) ? p.worktrees : []);
    const match = searchTree({
      tokens,
      projects: m.projects,
      workspaces: m.workspaces,
      showsProject: (p) => scopeShowsProject({ ...scope, project: p, direct: directOf(p), ownedProjects }),
      mainShown: (p) => scopeShowsMain({ ...scope, project: p, direct: directOf(p), total: sessionsTotal({ key: p.name, liveInstances: directOf(p), summary: p.sessions }, sessionsCache) }).sessions,
      worktreesOf: (p) => scopeWorktrees({ ...scope, project: p, worktrees: worktreesOf(p) }),
      rowsOf: (project, worktree) => placeRows(m, ui.filter, project, worktree),
    });
    const hits = new Map<string, SessionItem[]>();
    const keep = (project: string, worktree: string | null, ids: Set<string>) =>
      hits.set(placeKeyOf(project, worktree), placeRows(m, ui.filter, project, worktree).filter((r) => ids.has(r.sessionId)));
    for (const [name, pm] of match.projects) {
      if (pm.kind !== 'narrowed') continue;
      if (pm.main) keep(name, null, pm.main);
      for (const [wt, hit] of pm.worktrees) if (hit.kind === 'narrowed') keep(name, wt, hit.sessions);
    }
    return { active: true, query, tokens, match, hits, collapsed };
    // `version`: the search's held rows changed.
  }, [tokens, query, collapsed, m, ui.filter, m.cacheVersion, version]);
}

/** A row's open state: the user's, or while the filter has force-opened it, its own transient one. */
const openUnder = (tf: TextFilter, key: string, forced: boolean, userOpen: boolean) => (tf.active && forced ? !tf.collapsed.includes(key) : userOpen);
/** A row's fold action: the filter's transient toggle for a force-opened row, else the user's. */
const foldUnder = (tf: TextFilter, key: string, forced: boolean, user: () => void) => () => { if (tf.active && forced) toggleForced(key); else user(); };

/** The workspace tier: a full-width, opaque, sticky band (it bleeds over the list wrapper's px-2 in AppSidebar). */
const BAND = 'sticky top-0 z-10 -mx-2 flex h-8 items-center border-y border-sidebar-border bg-sidebar-accent pr-3 pl-2';
/** The transient fold key of the Other projects band: no `ws:`, `p:` or `w:` prefix, so it matches no other row. */
const OTHER_FOLD = 'other';

/** A band's toggle: the caret in the chevron column and the icon in the slot column, so the icon sits over the project folders. */
function BandToggle({ open, onToggle, icon, children }: { open: boolean; onToggle: () => void; icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onToggle}
      className="flex min-w-0 flex-1 items-center text-left text-foreground/80 hover:text-foreground"
    >
      <span className="flex w-4 shrink-0 justify-center"><ChevronRightIcon className={cn('size-3.5 text-muted-foreground transition-transform', open && 'rotate-90')} /></span>
      <span className="ml-1 flex w-4 shrink-0 justify-center">{icon}</span>
      {children}
    </button>
  );
}

/** Under a band an open project row sticks below it, so a selected row is revealed clear of both (reveal.ts scrolls `block: 'nearest'`). */
const BANDED_LIST = '[&_[data-active]]:scroll-mt-[68px]';
/** In a flat list only the open project row sticks. */
const FLAT_LIST = '[&_[data-active]]:scroll-mt-9';

/** A place's session rows, newest first: the cached disk list overlaid with live instances, narrowed by the filter. Loads only when `load`. */
function useSessionRows({ ctx, project, worktreeName, liveInstances, load }: {
  ctx: Ctx; project: string; worktreeName: string | null; liveInstances: Instance[]; load: boolean;
}) {
  useSignal(sessionsSignal);
  const key = placeKeyOf(project, worktreeName);
  // While the text filter holds this place's list (under its current fingerprint) the tree need not fetch it again.
  const covered = ctx.tf.active && searchCovers(key);
  React.useEffect(() => { if (load && !covered) void ensureSessions(project, worktreeName); }, [load, covered, project, worktreeName, ctx.m.cacheVersion]);
  const status = sessionsStatus(key);
  const narrowTo = ctx.tf.hits.get(key);
  const narrowIds = narrowTo ? new Set(narrowTo.map((r) => r.sessionId)) : null;
  const rows = scopeSessionRows(mergeLive(sessionsCache.get(key) ?? (ctx.tf.active ? heldRowsOf(key) : null) ?? [], liveInstances), ctx.ui.filter)
    .filter((s) => !s.archived && (!narrowIds || narrowIds.has(s.sessionId)));
  return { key, status, rows };
}

/** A listed place's session rows as tree children at `depth`, or the one note saying why it has none: Loading, an error or No sessions. */
function sessionKids({ ctx, project, worktreeName, depth, data, showOwner }: {
  ctx: Ctx; project: string; worktreeName: string | null; depth: number; data: ReturnType<typeof useSessionRows>; showOwner: boolean;
}): TreeKid[] {
  const kids: TreeKid[] = data.rows.map((s) => {
    const owner = showOwner ? ctx.m.rowOwner(s) : null;
    return {
      key: `s:${s.sessionId}`,
      bar: owner,
      node: (
        <SessionRow
          session={s}
          projectName={project}
          worktreeName={worktreeName}
          depth={depth}
          activeId={ctx.m.activeId}
          unread={ctx.m.unread.get(s.sessionId) ?? 0}
          owner={owner}
          stage={stageText(s)}
          ownerTitle={ctx.m.ownerTitle}
          highlight={ctx.tf.active ? ctx.tf.tokens : undefined}
        />
      ),
    };
  });
  if (data.rows.length > 0) return kids;
  const note = data.status === 'loading'
    ? <NoteRow depth={depth} icon={<LoaderCircleIcon className="size-3 animate-spin" />} text="Loading…" data-sessions-note={data.key} />
    : data.status === 'error'
      ? <ErrorNote depth={depth} placeKey={data.key} />
      : <NoteRow depth={depth} text="No sessions" data-sessions-note={data.key} />;
  return [{ key: `note:${data.key}`, node: note }];
}

/** A place's failed load: one truncated line, the full message on hover. */
function ErrorNote({ depth, placeKey }: { depth: number; placeKey: string }) {
  const text = `Couldn't load sessions: ${sessionsError(placeKey)}`;
  return <NoteRow depth={depth} tone="error" icon={<ServerOffIcon className="size-3.5" />} text={text} title={text} data-sessions-note={placeKey} />;
}

/** A place's roll-up: its session count (its hit rows under a narrowing filter) and its live instances' run states. */
function placeRollup(live: Instance[], total: number, hits: SessionItem[] | undefined): Rollup {
  if (!hits) return rollupOf(live, total);
  const ids = new Set(hits.map((r) => r.sessionId));
  return rollupOf(live.filter((i) => i.sessionId && ids.has(i.sessionId)), hits.length);
}

function worktreeFacts(ctx: Ctx, project: Project, wt: Worktree) {
  const key = placeKeyOf(project.name, wt.worktreeName);
  const live = ctx.m.byWorktree.get(key) ?? [];
  const hits = ctx.tf.hits.get(key);
  const total = hits ? hits.length : sessionsTotal({ key, liveInstances: live, summary: wt.sessions }, sessionsCache);
  return { key, live, total, rollup: placeRollup(live, total, hits) };
}

function WorktreeItem({ ctx, project, wt }: { ctx: Ctx; project: Project; wt: Worktree }) {
  const { key, live, total, rollup } = worktreeFacts(ctx, project, wt);
  const own = worktreeOwnership(ctx.m.barOwners.get(key));
  // A conductor filter opens the worktrees it lists without recording it as the user's choice.
  const ownerForced = !!filterOwner(ctx.ui.filter);
  const forced = !!ctx.tf.match?.forced.worktrees.has(key);
  const open = ownerForced || openUnder(ctx.tf, `w:${key}`, forced, ctx.ui.expandedWorktrees.includes(key));
  const toggle = foldUnder(ctx.tf, `w:${key}`, forced, () => setWorktreeOpen(key, !open));
  const data = useSessionRows({ ctx, project: project.name, worktreeName: wt.worktreeName, liveInstances: live, load: open && total > 0 });
  return (
    <div data-worktree={key}>
      <WorktreeHead
        project={project.name}
        wt={wt}
        depth={1}
        owner={own.kind === 'single' ? own.owner : null}
        ownerTitle={ctx.m.ownerTitle}
        chevron={total > 0 ? <Chevron depth={1} open={open} label="Sessions" onToggle={() => { if (!ownerForced) toggle(); }} /> : null}
        rollup={<PlaceRollUp r={rollup} />}
        menu={<WorktreeMenu project={project} worktree={wt.worktreeName} />}
        highlight={ctx.tf.active ? ctx.tf.tokens : undefined}
      />
      {total > 0 && open && (
        <TreeKids
          depth={1}
          items={sessionKids({ ctx, project: project.name, worktreeName: wt.worktreeName, depth: 2, data, showOwner: own.kind !== 'single' })}
        />
      )}
    </div>
  );
}

export function ProjectItem({ ctx, project: p, banded }: { ctx: Ctx; project: Project; banded: boolean }) {
  const direct = ctx.m.directByProject.get(p.name) ?? [];
  const worktrees: Worktree[] = Array.isArray(p.worktrees) ? p.worktrees : [];
  const owner = filterOwner(ctx.ui.filter);
  const pm = ctx.tf.match?.projects.get(p.name);
  const narrowed = pm?.kind === 'narrowed' ? pm : null;
  const mainHits = ctx.tf.hits.get(p.name);
  const total = narrowed ? (mainHits?.length ?? 0) : sessionsTotal({ key: p.name, liveInstances: direct, summary: p.sessions }, sessionsCache);
  const shown = scopeShowsMain({ ...scopeOf(ctx.m, ctx.ui), project: p, direct, total });
  const showSessions = narrowed ? !!narrowed.main : shown.sessions;
  const showWorktrees = narrowed ? narrowed.worktrees.size > 0 : shown.worktrees;
  const scoped = showWorktrees ? scopeWorktrees({ ...scopeOf(ctx.m, ctx.ui), project: p, worktrees }) : [];
  const listed = narrowed ? scoped.filter((wt) => narrowed.worktrees.has(wt.worktreeName)) : scoped;
  const forced = !!ctx.tf.match?.forced.projects.has(p.name);
  // Unscoped and unfiltered: a filter changes what is listed, not whether the project has a worktree or a session.
  // Any worktree counts, so only the main checkout's sessions need counting.
  const hasContent = projectHasContent(p, sessionsTotal({ key: p.name, liveInstances: direct, summary: p.sessions }, sessionsCache));
  const open = openUnder(ctx.tf, `p:${p.name}`, forced, projectOpenOf({
    opened: ctx.ui.openedProjects.includes(p.name), collapsed: ctx.ui.collapsedProjects.includes(p.name), hasContent,
  }));
  const toggle = foldUnder(ctx.tf, `p:${p.name}`, forced, () => setProjectOpen(p.name, !open));
  const data = useSessionRows({ ctx, project: p.name, worktreeName: null, liveInstances: direct, load: open && showSessions });
  const rollup = addRollups([
    ...(showSessions ? [placeRollup(direct, total, narrowed ? mainHits : undefined)] : []),
    ...listed.map((wt) => worktreeFacts(ctx, p, wt).rollup),
  ]);
  const kids: TreeKid[] = [];
  if (open) {
    if (showSessions) kids.push(...sessionKids({ ctx, project: p.name, worktreeName: null, depth: 1, data, showOwner: true }));
    for (const wt of listed) {
      const own = worktreeOwnership(ctx.m.barOwners.get(placeKeyOf(p.name, wt.worktreeName)));
      kids.push({ key: `w:${wt.worktreeName}`, bar: own.kind === 'single' ? own.owner : null, node: <WorktreeItem ctx={ctx} project={p} wt={wt} /> });
    }
    if (!showSessions && worktrees.length === 0 && !owner && !narrowed) {
      kids.push({ key: 'empty', node: <NoteRow depth={1} text="No sessions yet · start one from ⋮" data-project-empty /> });
    }
  }
  const allInstances = ctx.m.instances.filter((i) => i.project === p.name);
  const sticky = open && kids.length > 0;
  return (
    <li data-project={p.name}>
      <ProjectRow
        project={p}
        chevron={<Chevron depth={0} open={open} label="Sessions and worktrees" onToggle={toggle} />}
        rollup={<PlaceRollUp r={rollup} />}
        menu={<ProjectMenu project={p} instanceCount={allInstances.length} />}
        highlight={ctx.tf.active ? ctx.tf.tokens : undefined}
        sticky={sticky}
        // The offset only on a sticky row: on a relative one it would shift the row out of its own list item.
        className={sticky ? (banded ? 'top-8' : 'top-0') : undefined}
      />
      <TreeKids depth={0} items={kids} />
    </li>
  );
}

export function ProjectsList({ m: full }: { m: SidebarModel }) {
  const hostScope = useProjectsScope();
  const m = React.useMemo(() => (hostScope ? { ...full, projects: full.projects.filter((p) => inProjectsScope(p, hostScope)) } : full), [full, hostScope]);
  const ui = useSidebarUi();
  const tf = useProjectsTextFilter(m, ui);
  const searching = useSearchPending();
  const ctx = { m, ui, tf };
  const loaded = useStore(appStore, (s) => s.projectsLoaded);
  if (full.projects.length === 0 && !loaded) {
    return (
      <div role="status" aria-label="Loading projects" className="flex items-center justify-center gap-2 px-3 py-6 text-sm text-muted-foreground">
        <LoaderCircleIcon className="size-4 animate-spin" />Loading projects…
      </div>
    );
  }
  if (full.projects.length === 0) {
    return <div className="px-3 py-6 text-center text-sm text-muted-foreground">No projects yet</div>;
  }
  if (hostScope && m.projects.length === 0) {
    return <div data-host-scope-empty className="px-3 py-6 text-center text-sm text-muted-foreground">No projects in this window</div>;
  }
  const owner = filterOwner(ui.filter);
  const ownedProjects = owner ? filterProjects(owner, m.instances, m.spawns, m.registered) : new Set<string>();
  const scope = scopeOf(m, ui);
  const visible = (p: Project) => (tf.match
    ? tf.match.projects.has(p.name)
    : scopeShowsProject({ ...scope, project: p, direct: m.directByProject.get(p.name) ?? [], ownedProjects }));
  const { groups, unassigned } = groupProjects({
    projects: m.projects, workspaces: m.workspaces, visible, filtering: !!ui.filter || tf.active || hostScope !== null,
    // A name hit keeps a member-less band only unscoped: under a host scope a band with no in-scope project is hidden.
    keep: (w) => !hostScope && !ui.filter && !!tf.match?.workspaces.has(w),
  });
  const hl = tf.active ? tf.tokens : undefined;
  return (
    <div className="space-y-2" data-project-list>
      {searching && tf.active && (
        <div role="status" data-filter-pending className="flex items-center gap-1.5 px-2 text-xs text-muted-foreground">
          <LoaderCircleIcon className="size-3 animate-spin" /> Searching sessions…
        </div>
      )}
      {groups.map((g) => {
        const forced = !!tf.match?.forced.workspaces.has(g.workspace);
        const open = openUnder(tf, `ws:${g.workspace}`, forced, ui.expandedWorkspaces.includes(g.workspace));
        const toggle = foldUnder(tf, `ws:${g.workspace}`, forced, () => setWorkspaceOpen(g.workspace, !open));
        return (
          <section key={g.workspace} data-workspace={g.workspace}>
            <div className={cn(BAND, 'group/row')} data-workspace-band={g.workspace}>
              <BandToggle open={open} onToggle={toggle} icon={<LayersIcon className="size-3.5 text-muted-foreground" data-workspace-icon />}>
                <span className="ml-1 truncate text-xs font-semibold tracking-wider uppercase"><Highlight text={g.workspace} tokens={hl} /></span>
                <span className="ml-1.5 text-[11px] text-muted-foreground tabular-nums">({tf.active ? g.members.length : g.count})</span>
              </BandToggle>
              <IconAction label={`Edit workspace ${g.workspace}`} onClick={() => openWorkspaceDialog(g.workspace)} className={REVEAL}>
                <PencilIcon className="size-3" />
              </IconAction>
            </div>
            {open && (
              g.members.length === 0
                ? <NoteRow depth={0} text="No projects in this workspace · use the pencil to add some" />
                : <ul className={BANDED_LIST}>{g.members.map((p) => <ProjectItem key={p.name} ctx={ctx} project={p} banded />)}</ul>
            )}
          </section>
        );
      })}
      {unassigned.length > 0 && (() => {
        // A flat list has no band to reopen it, so it never folds. The filter lists only hits, so it opens the band.
        const otherOpen = groups.length === 0 || openUnder(tf, OTHER_FOLD, true, !ui.otherProjectsCollapsed);
        const toggleOther = foldUnder(tf, OTHER_FOLD, true, () => setOtherProjectsOpen(!otherOpen));
        return (
          <section data-workspace="">
            {groups.length > 0 && (
              <div className={BAND} data-workspace-band="" data-unassigned-header>
                <BandToggle open={otherOpen} onToggle={toggleOther} icon={<FoldersIcon className="size-3.5 text-muted-foreground" data-workspace-icon />}>
                  <span className="ml-1 truncate text-xs font-semibold tracking-wider uppercase">Other projects</span>
                </BandToggle>
              </div>
            )}
            {otherOpen && (
              <ul className={groups.length > 0 ? BANDED_LIST : FLAT_LIST}>
                {unassigned.map((p) => <ProjectItem key={p.name} ctx={ctx} project={p} banded={groups.length > 0} />)}
              </ul>
            )}
          </section>
        );
      })()}
      {groups.length === 0 && unassigned.length === 0 && (tf.active ? (
        <div data-filter-empty className="flex flex-col items-center gap-2 px-3 py-4 text-center text-xs text-muted-foreground">
          <span>No matches for '{tf.query.trim()}'</span>
          <Button variant="outline" size="sm" onClick={clearQuery}>Clear filter</Button>
        </div>
      ) : (
        <div className="px-3 py-4 text-center text-xs text-muted-foreground">Nothing matches this filter</div>
      ))}
    </div>
  );
}

export { chipsOf };
