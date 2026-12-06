import { ArrowDownIcon, ArrowUpIcon, ChevronRightIcon, PencilIcon, Trash2Icon } from 'lucide-react';
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu';
import { openTopicDialog } from '@/features/dialogs/api';
import { deleteTopicConfirmed, moveTopic } from '@/features/topics';
import { RowMenu } from './RowMenu';
import { conductorTitle, hasSessionId, sectionLeadRow, sessionFromInstance, stageText, workersOf, type ConductorChip, type ConductorRow } from '@shared/conductors';
import { ALL_SCOPE, topicColor, type TopicSection as Section } from '@shared/topics';
import { conductorColor } from '@shared/conductorColor';
import { cn } from '@/lib/utils';
import type { Instance, Project, Worktree } from '@/state/types';
import { resumeSession } from '@/app/sessionActions';
import { selectInstance } from '@/app/controller';
import { CONDUCT_PROJECT } from '@shared/conductors';
import { chipsOf, placeKeyOf, rollupOf, treeRowKeyOf, wtName } from './derive';
import { setConductorOpen, setParkedOpen, setTopicOpen, setTreeRowOpen, sidebarStore, useSidebarUi } from './state';
import { Dot, dotTitle, ProjectRow, rowName, SessionRow, WorktreeHead } from './rows';
import { Chevron, PlaceRollUp, TimeBadge, TreeKids, TreeRow, type TreeKid } from './tree';
import { ConductorMenu } from './ConductorMenu';
import { useViewOnly } from '@/state/viewOnly';
import { ProjectMenu } from './ProjectMenu';
import { WorktreeMenu } from './WorktreeMenu';
import { useHostActiveSid } from './hostActive';
import { conductorDragProps, useTopicDrop } from './conductorDrag';
import { useMediaQuery, TOUCH_PRIMARY_QUERY } from '@/lib/useMediaQuery';
import type { SidebarModel } from './useSidebarModel';

/** Workers as session rows at `depth`, most recently active first. */
function workerKids(m: SidebarModel, workers: Instance[], projectName: string, worktreeName: string | null, depth: number): TreeKid[] {
  return workers.filter(hasSessionId).map(sessionFromInstance)
    .sort((a, b) => (b.lastActivity ?? 0) - (a.lastActivity ?? 0))
    .map((s) => ({
      key: `s:${s.sessionId}`,
      node: (
        <SessionRow
          session={s}
          projectName={projectName}
          worktreeName={worktreeName}
          depth={depth}
          activeId={m.activeId}
          unread={m.unread.get(s.sessionId) ?? 0}
          stage={stageText(s)}
        />
      ),
    }));
}

/** Workers' roll-up: their session rows, and how many run or need you. */
const workerRollup = (workers: Instance[]) => rollupOf(workers.filter(hasSessionId), workers.filter(hasSessionId).length);

/**
 * A conductor's expanded tree, its children at `depth`: each live section lead it spawned, as a nested conductor block,
 * most recently active first; then each chip project, holding its main-checkout workers, then its worktrees. The
 * conductor project gets no project row: its live workers are those section leads. Inside a block only lead blocks carry
 * an owner bar; projects, worktrees and workers hang on grey rails. A project row carries its ⋮ only when the project
 * list holds its record, and a worktree row only when that project lists it.
 */
function ConductorTree({ m, sid, chips, depth }: { m: SidebarModel; sid: string; chips: ConductorChip[]; depth: number }) {
  const ui = useSidebarUi();
  const workers = workersOf(sid, m.instances);
  const byName = new Map(m.projects.map((p) => [p.name, p]));
  const leads = workers.filter((w) => w.project === CONDUCT_PROJECT).filter(hasSessionId)
    .map((w) => ({ c: sectionLeadRow(w, m.conductRows), stage: stageText(w) }))
    .filter(({ c }) => c.live)
    .sort((a, b) => (b.c.lastActivity ?? 0) - (a.c.lastActivity ?? 0));
  const kids: TreeKid[] = leads.map(({ c, stage }) => ({
    key: `c:${c.sessionId}`,
    bar: c.sessionId,
    node: <ConductorBlock m={m} c={c} depth={depth} open={ui.expandedConductors.includes(c.sessionId)} nested stage={stage} />,
  }));
  for (const chip of chips.filter((ch) => ch.project !== CONDUCT_PROJECT)) {
    const full = byName.get(chip.project);
    const p: Project = full ?? ({ name: chip.project, worktrees: [] } as unknown as Project);
    const mine = workers.filter((w) => w.project === chip.project);
    const direct = mine.filter((w) => !wtName(w));
    const byWt = new Map<string, Instance[]>();
    for (const w of mine) {
      const n = wtName(w);
      if (!n) continue;
      if (!byWt.has(n)) byWt.set(n, []);
      byWt.get(n)!.push(w);
    }
    const listed = new Map<string, Worktree>((Array.isArray(p.worktrees) ? p.worktrees : []).map((w) => [w.worktreeName, w]));
    const recorded = (chip.worktrees as string[]).filter((n) => listed.has(n) && !byWt.has(n));
    const names = [...byWt.keys(), ...recorded].sort((a, b) => a.localeCompare(b));
    const projectKey = treeRowKeyOf(sid, chip.project);
    const projectOpen = !ui.collapsedTreeRows.includes(projectKey);
    const children: TreeKid[] = projectOpen ? [
      ...workerKids(m, direct, chip.project, null, depth + 1),
      ...names.map((n): TreeKid => {
        const ws = byWt.get(n);
        const listedWt = listed.get(n);
        const wt: Worktree = listedWt ?? { ...ws![0].worktree, worktreeName: n };
        const wtKey = treeRowKeyOf(sid, placeKeyOf(chip.project, n));
        const wtOpen = !ui.collapsedTreeRows.includes(wtKey);
        return {
          key: `w:${n}`,
          node: (
            <div data-idle={!ws || undefined}>
              <WorktreeHead
                project={chip.project}
                wt={wt}
                depth={depth + 1}
                dim={!ws}
                chevron={ws && <Chevron depth={depth + 1} open={wtOpen} label="Sessions" onToggle={() => setTreeRowOpen(wtKey, !wtOpen)} />}
                rollup={ws && <PlaceRollUp r={workerRollup(ws)} />}
                menu={full && listedWt && <WorktreeMenu project={full} worktree={n} />}
              />
              {ws && wtOpen && <TreeKids depth={depth + 1} items={workerKids(m, ws, chip.project, n, depth + 2)} />}
            </div>
          ),
        };
      }),
    ] : [];
    kids.push({
      key: `p:${chip.project}`,
      node: (
        <div data-tree-project={chip.project}>
          <ProjectRow
            project={p}
            depth={depth}
            chevron={<Chevron depth={depth} open={projectOpen} label="Sessions and worktrees" onToggle={() => setTreeRowOpen(projectKey, !projectOpen)} />}
            rollup={<PlaceRollUp r={workerRollup(mine)} />}
            menu={full && <ProjectMenu project={full} instanceCount={m.instances.filter((i) => i.project === full.name).length} />}
          />
          <TreeKids depth={depth} items={children} />
        </div>
      ),
    });
  }
  return <TreeKids depth={depth - 1} items={kids} data-conductor-tree />;
}

/**
 * A conductor's block at `depth`: its row, and its tree once expanded. `nested` is a live section lead's, in its lead's
 * tree, with `stage` under its title. Collapsed, a root conductor or a lead shows its project chips; expanded, its project
 * rows name them instead.
 */
function ConductorBlock({ m, c, depth, open, nested = false, stage = null }: {
  m: SidebarModel; c: ConductorRow; depth: number; open: boolean; nested?: boolean; stage?: string | null;
}) {
  const sid: string = c.sessionId;
  const { text, untitled } = conductorTitle(c);
  const chips = chipsOf(sid, m.instances, m.spawns, m.registered);
  const unread = m.unread.get(sid) ?? 0;
  const hostSid = useHostActiveSid();
  const viewOnly = useViewOnly();
  const touch = useMediaQuery(TOUCH_PRIMARY_QUERY);
  const draggable = !nested && m.topics.topics.length > 0 && !touch && !viewOnly;
  const active = (!!c.instanceId && c.instanceId === m.activeId) || (hostSid !== null && sid === hostSid);
  const dot = {
    status: c.instanceDisplayStatus ?? c.instanceStatus ?? 'offline',
    awaitingWake: c.instanceAwaitingWake,
    waitingOnJob: c.instanceWaitingOnJob,
    awaitingUser: c.live ? c.awaitingUser : null,
    awaitingUserSource: c.awaitingUserSource,
  };
  const openSession = () => {
    if (c.instanceId) selectInstance(c.instanceId, { userGesture: true });
    else void resumeSession({ projectName: CONDUCT_PROJECT, worktreeName: null, sessionId: sid });
  };
  return (
    <div
      className={cn(!c.live && 'opacity-80')}
      style={{ '--owner-color': conductorColor(sid) } as React.CSSProperties}
      data-conductor={sid}
    >
      <TreeRow
        depth={depth}
        kind="conductor"
        active={active}
        onOpen={openSession}
        openTitle={sid}
        openLabel={rowName(text, dotTitle(dot), stage, unread)}
        rowProps={conductorDragProps(sid, draggable)}
        chevron={<Chevron depth={depth} open={open} label="Show workers" onToggle={() => setConductorOpen(sid, !open)} />}
        // Touch-transparent: Chromium's touch adjustment snaps a tap beside the chevron onto a small, fully covered target like the dot.
        lead={<Dot {...dot} className="pointer-coarse:pointer-events-none" />}
        text={
          <span className={cn('min-w-[2em] truncate text-sm', untitled && 'italic',
            // A section lead reads as a conducted row, as SessionRow colours one.
            nested ? 'text-info' : untitled && 'text-muted-foreground', active && 'text-foreground',
            // Selection is the fill and ring; weight marks unread only (docs/features/sessions.md → Selected session).
            unread > 0 && 'font-semibold')}>
            {text}
          </span>
        }
        gutter={<TimeBadge ms={c.lastActivity} unread={unread} />}
        menu={!viewOnly && <ConductorMenu m={m} c={c} label={text} nested={nested} />}
        sub={(stage || !open) && (
          <>
            {stage && <div className="truncate text-[11px] leading-4 font-normal text-plan" data-stage>{stage}</div>}
            {!open && (
              // Display-only: a click on a chip reaches no handler, the row's included.
              <div className="flex flex-wrap gap-1 pt-1" onClick={(e) => e.stopPropagation()} data-chips>
                {chips.length === 0
                  ? <span className="text-[11px] text-muted-foreground/70 italic">no live workers</span>
                  : chips.map((ch) => (
                    <span
                      key={`${ch.live ? 'live' : 'idle'}:${ch.project}`}
                      data-chip={ch.live ? 'live' : 'idle'}
                      className={cn(
                        'rounded-full px-2 text-[11px] leading-5',
                        ch.live ? 'bg-[color-mix(in_oklch,var(--owner-color)_22%,transparent)] font-medium text-foreground' : 'border border-dashed border-muted-foreground/40 text-muted-foreground',
                      )}
                    >
                      {ch.project}
                    </span>
                  ))}
              </div>
            )}
          </>
        )}
      />
      {open && <ConductorTree m={m} sid={sid} chips={chips} depth={depth + 1} />}
    </div>
  );
}

/** Conductor blocks at the list's root, each on its own colour bar. */
const rootBlocks = (m: SidebarModel, list: ConductorRow[], expanded: string[]): TreeKid[] =>
  list.map((c) => ({ key: c.sessionId, bar: c.sessionId, node: <ConductorBlock m={m} c={c} depth={0} open={expanded.includes(c.sessionId)} /> }));

/** A topic section header's ⋮: Edit topic…, Move up / Move down (not past either end), Delete topic…. */
function TopicMenu({ m, section }: { m: SidebarModel; section: Section }) {
  const list = m.topics.topics;
  const i = list.findIndex((t) => t.id === section.key);
  const topic = list[i];
  const inactive = countInactive(m, topic.id);
  return (
    <RowMenu label="Topic menu">
      <DropdownMenuItem onSelect={() => openTopicDialog(topic.id)}><PencilIcon />Edit topic…</DropdownMenuItem>
      {i > 0 && <DropdownMenuItem onSelect={() => void moveTopic(topic.id, -1)}><ArrowUpIcon />Move up</DropdownMenuItem>}
      {i < list.length - 1 && <DropdownMenuItem onSelect={() => void moveTopic(topic.id, 1)}><ArrowDownIcon />Move down</DropdownMenuItem>}
      <DropdownMenuSeparator />
      <DropdownMenuItem variant="destructive" onSelect={() => void deleteTopicConfirmed(topic, section.live.length + section.parked.length + inactive, inactive)}>
        <Trash2Icon />Delete topic…
      </DropdownMenuItem>
    </RowMenu>
  );
}

/** The unparked inactive conductors filed under `topicId`: the Inactive group lists them, not the section. */
const countInactive = (m: SidebarModel, topicId: string) =>
  m.conductors.inactive.filter((c) => m.topics.members[c.sessionId]?.topic === topicId && !m.topics.members[c.sessionId]?.parked).length;

/** A topic section's header: its caret, colour bar, name, conductor count and waiting · running roll-up, and a topic's ⋮. */
function TopicSectionHeader({ m, section, open }: { m: SidebarModel; section: Section; open: boolean }) {
  const viewOnly = useViewOnly();
  const topic = m.topics.topics.find((t) => t.id === section.key);
  const name = topic?.name ?? 'Other';
  const counts = m.counts[section.key] ?? { waiting: 0, running: 0 };
  const n = section.live.length + section.parked.length;
  const drop = useTopicDrop(section.key);
  return (
    <div
      {...drop.props}
      className={cn('group/row flex items-center gap-1 rounded-lg pr-1 hover:bg-sidebar-accent', drop.over && 'bg-sidebar-accent ring-2 ring-primary/60')}
      data-topic-head={section.key}
      data-drop-target={drop.over || undefined}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setTopicOpen(section.key, !open)}
        className="flex min-h-8 min-w-0 flex-1 items-center gap-1.5 rounded-lg px-1.5 text-left text-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        <ChevronRightIcon className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
        <span aria-hidden className={cn('h-4 w-[3px] shrink-0 rounded-full', !topic && 'bg-muted-foreground/40')} style={topic ? { backgroundColor: topicColor(topic.color) } : undefined} />
        <span className={cn('min-w-0 truncate font-semibold', !topic && 'text-muted-foreground')}>{name}</span>
        <span className="shrink-0 rounded-full bg-muted px-1.5 text-[11px] leading-[17px] text-muted-foreground" data-topic-count>{n}</span>
        {(counts.waiting > 0 || counts.running > 0) && (
          <span className="ml-auto shrink-0 text-[11px] whitespace-nowrap text-muted-foreground" data-topic-rollup>
            <span className="text-warning">{counts.waiting} waiting</span> · <span className="text-success">{counts.running} running</span>
          </span>
        )}
      </button>
      {topic && !viewOnly && <TopicMenu m={m} section={section} />}
    </div>
  );
}

/** One topic section: its live conductors, then its Parked group (closed by default). Headerless when no topic exists. */
function TopicSectionBlock({ m, section, headed, emptyNote }: { m: SidebarModel; section: Section; headed: boolean; emptyNote: boolean }) {
  const ui = useSidebarUi();
  const open = !headed || !ui.collapsedTopics.includes(section.key);
  const parkedOpen = ui.openParked.includes(section.key);
  const body = (
    <>
      <TreeKids depth={-1} items={rootBlocks(m, section.live, ui.expandedConductors)} />
      {section.parked.length > 0 && (
        <div data-parked={section.key}>
          <button
            type="button"
            aria-expanded={parkedOpen}
            onClick={() => setParkedOpen(section.key, !parkedOpen)}
            className="flex h-7 w-full items-center gap-1 rounded-md pr-1.5 pl-4 text-left text-[11px] text-muted-foreground hover:bg-sidebar-accent"
          >
            <ChevronRightIcon className={cn('size-3.5 transition-transform', parkedOpen && 'rotate-90')} />
            Parked ({section.parked.length})
          </button>
          {parkedOpen && <TreeKids depth={-1} items={rootBlocks(m, section.parked, ui.expandedConductors)} />}
        </div>
      )}
      {emptyNote && <div className="px-3 py-4 text-center text-sm text-muted-foreground" data-conductors-empty>No conductors in this topic · tap Conduct</div>}
    </>
  );
  if (!headed) return body;
  return (
    <section className="mt-1" data-topic-section={section.key}>
      <TopicSectionHeader m={m} section={section} open={open} />
      {open && body}
    </section>
  );
}

export function ConductorsList({ m }: { m: SidebarModel }) {
  const ui = useSidebarUi();
  const { live, inactive: allInactive } = m.conductors;
  if (live.length === 0 && allInactive.length === 0) {
    return <div className="px-3 py-6 text-center text-sm text-muted-foreground" data-conductors-empty>No conductors yet · tap Conduct</div>;
  }
  const { sections, inactive } = m.groups;
  const headed = m.topics.topics.length > 0;
  // Scoped to one section with nothing in it or in its Inactive: say so under its header.
  const scopedEmpty = m.scope !== ALL_SCOPE && inactive.length === 0 && sections.every((s) => s.live.length + s.parked.length === 0);
  return (
    <div data-conductor-list>
      {sections.map((s) => (
        <TopicSectionBlock key={s.key} m={m} section={s} headed={headed} emptyNote={scopedEmpty} />
      ))}
      {inactive.length > 0 && (
        <div className="mt-2" data-conductors-inactive>
          <button
            type="button"
            aria-expanded={ui.inactiveOpen}
            onClick={() => sidebarStore.set({ inactiveOpen: !ui.inactiveOpen })}
            className="flex h-7 w-full items-center gap-1 rounded-md px-1.5 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase hover:bg-sidebar-accent"
          >
            <ChevronRightIcon className={cn('size-3.5 transition-transform', ui.inactiveOpen && 'rotate-90')} />
            Inactive ({inactive.length})
          </button>
          {ui.inactiveOpen && <TreeKids depth={-1} items={rootBlocks(m, inactive, ui.expandedConductors)} />}
        </div>
      )}
    </div>
  );
}
