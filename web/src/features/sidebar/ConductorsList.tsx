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
import { chipsOf, wtName } from './derive';
import { setConductorOpen, setParkedOpen, setTopicOpen, sidebarStore, useSidebarUi } from './state';
import { Ago, Dot, dotTitle, ProjectRow, RAIL, rowName, SessionRow, UnreadPill, WorktreeHead } from './rows';
import { ConductorMenu } from './ConductorMenu';
import { useViewOnly } from '@/state/viewOnly';
import { ProjectMenu } from './ProjectMenu';
import { WorktreeMenu } from './WorktreeMenu';
import { useHostActiveSid } from './hostActive';
import { conductorDragProps, useTopicDrop } from './conductorDrag';
import { useMediaQuery, TOUCH_PRIMARY_QUERY } from '@/lib/useMediaQuery';
import type { SidebarModel } from './useSidebarModel';

function WorkerList({ m, workers, projectName, worktreeName }: { m: SidebarModel; workers: Instance[]; projectName: string; worktreeName: string | null }) {
  const rows = workers.filter(hasSessionId).map(sessionFromInstance)
    .sort((a, b) => (b.lastActivity ?? 0) - (a.lastActivity ?? 0));
  return (
    <ul className={cn(RAIL, 'space-y-px')}>
      {rows.map((s) => (
        <SessionRow
          key={s.sessionId}
          session={s}
          projectName={projectName}
          worktreeName={worktreeName}
          activeId={m.activeId}
          unread={m.unread.get(s.sessionId) ?? 0}
          showDelete={false}
          stage={stageText(s)}
        />
      ))}
    </ul>
  );
}

/**
 * A conductor's expanded tree: each live section lead it spawned, as a nested conductor block, most recently active
 * first; then each chip project, its main-checkout workers, then its worktrees. The conductor project gets no
 * project group: its live workers are those section leads.
 * A project row carries its ⋮ only when the project list holds its record, and a worktree row only when that project lists it.
 */
function ConductorTree({ m, sid, chips }: { m: SidebarModel; sid: string; chips: ConductorChip[] }) {
  const ui = useSidebarUi();
  const workers = workersOf(sid, m.instances);
  const byName = new Map(m.projects.map((p) => [p.name, p]));
  const leads = workers.filter((w) => w.project === CONDUCT_PROJECT).filter(hasSessionId)
    .map((w) => ({ c: sectionLeadRow(w, m.conductRows), stage: stageText(w) }))
    .filter(({ c }) => c.live)
    .sort((a, b) => (b.c.lastActivity ?? 0) - (a.c.lastActivity ?? 0));
  return (
    <ul className="space-y-0.5 py-1 pl-1" data-conductor-tree>
      {leads.map(({ c, stage }) => (
        <ConductorBlock key={c.sessionId} m={m} c={c} open={ui.expandedConductors.includes(c.sessionId)} nested stage={stage} />
      ))}
      {chips.filter((ch) => ch.project !== CONDUCT_PROJECT).map((chip) => {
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
        return (
          <li key={chip.project} className="ml-4">
            <ProjectRow
              project={p}
              menu={full && <ProjectMenu project={full} instanceCount={m.instances.filter((i) => i.project === full.name).length} />}
            />
            {direct.length > 0 && <WorkerList m={m} workers={direct} projectName={chip.project} worktreeName={null} />}
            {names.length > 0 && (
              <ul className={cn(RAIL, 'space-y-px')}>
                {names.map((n) => {
                  const ws = byWt.get(n);
                  const listedWt = listed.get(n);
                  const wt: Worktree = listedWt ?? { ...ws![0].worktree, worktreeName: n };
                  return (
                    <li key={n} data-idle={!ws || undefined}>
                      <WorktreeHead project={chip.project} wt={wt} dim={!ws} menu={full && listedWt && <WorktreeMenu project={full} worktree={n} />} />
                      {ws && <WorkerList m={m} workers={ws} projectName={chip.project} worktreeName={n} />}
                    </li>
                  );
                })}
              </ul>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** A conductor's block; `nested` is a live section lead's, in its lead's tree: no chip row, and `stage` under its title. */
function ConductorBlock({ m, c, open, nested = false, stage = null }: { m: SidebarModel; c: ConductorRow; open: boolean; nested?: boolean; stage?: string | null }) {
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
    <li
      className={cn('relative rounded-lg pl-[3px]', !c.live && 'opacity-80')}
      style={{ '--owner-color': conductorColor(sid) } as React.CSSProperties}
      data-conductor={sid}
    >
      <span className={cn('absolute inset-y-1 left-0 w-[3px] rounded-full bg-[var(--owner-color)]', !c.live && 'opacity-50')} />
      {/* As a session row: the row is the pointer target, the button its keyboard target, the caret and actions beside it. */}
      <div
        onClick={openSession}
        {...conductorDragProps(sid, draggable)}
        data-row
        data-active={active || undefined}
        className={cn(
          'group/row flex min-h-8 cursor-pointer items-center gap-1.5 rounded-md pr-1 pl-0.5 text-sm hover:bg-sidebar-accent has-[>[data-row-open]:focus-visible]:ring-2 has-[>[data-row-open]:focus-visible]:ring-ring',
          active && 'bg-sidebar-accent ring-1 ring-border',
        )}
      >
        {/* On touch the caret's own box widens to its column and a plain row's height, its negative margins keeping the dot's place:
            Chromium's touch adjustment weighs an element's own box, never a hit area painted outside it. */}
        <button
          type="button"
          aria-expanded={open}
          aria-label="Show workers"
          onClick={(e) => { e.stopPropagation(); setConductorOpen(sid, !open); }}
          className="flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none pointer-coarse:-mx-0.5 pointer-coarse:h-8 pointer-coarse:w-6"
        >
          <ChevronRightIcon className={cn('size-3.5 transition-transform', open && 'rotate-90')} />
        </button>
        {/* No handler of its own: Enter and Space click it, and the click bubbles to the row's. */}
        <button type="button" title={sid} aria-label={rowName(text, dotTitle(dot), stage, unread)} className="-ml-1 flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 self-stretch py-1 text-left outline-none" data-row-open>
          {/* Touch-transparent: Chromium's touch adjustment snaps a tap beside the caret onto a small, fully covered target like the dot over the caret's larger box. */}
          <Dot {...dot} className="pointer-coarse:pointer-events-none" />
          <span className="flex min-w-[2em] flex-1 flex-col">
            <span className={cn('truncate', untitled && 'italic',
              // A section lead reads as a conducted row, as SessionRow colours one.
              nested ? 'text-info' : untitled && 'text-muted-foreground', active && 'text-foreground',
              // Selection is the fill and ring above; weight marks unread only (docs/features/sessions.md → Selected session).
              unread > 0 && 'font-semibold')}>
              {text}
            </span>
            {stage && <span className="truncate text-[11px] font-normal text-plan" data-stage>{stage}</span>}
          </span>
          <Ago ms={c.lastActivity} />
          <UnreadPill n={unread} />
        </button>
        {!viewOnly && <ConductorMenu m={m} c={c} label={text} nested={nested} />}
      </div>
      {!nested && <div className="flex flex-wrap gap-1 pt-0.5 pb-1.5 pl-6" data-chips>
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
      </div>}
      {open && <ConductorTree m={m} sid={sid} chips={chips} />}
    </li>
  );
}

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
      {section.live.length > 0 && (
        <ul className="space-y-1">
          {section.live.map((c) => <ConductorBlock key={c.sessionId} m={m} c={c} open={ui.expandedConductors.includes(c.sessionId)} />)}
        </ul>
      )}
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
          {parkedOpen && (
            <ul className="space-y-1">
              {section.parked.map((c) => <ConductorBlock key={c.sessionId} m={m} c={c} open={ui.expandedConductors.includes(c.sessionId)} />)}
            </ul>
          )}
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
          {ui.inactiveOpen && (
            <ul className="space-y-1">
              {inactive.map((c) => <ConductorBlock key={c.sessionId} m={m} c={c} open={ui.expandedConductors.includes(c.sessionId)} />)}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
