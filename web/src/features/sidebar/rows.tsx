import * as React from 'react';
import {
  FolderGit2Icon, FolderIcon, GitBranchIcon, LockIcon, ServerIcon,
  ServerOffIcon, ArchiveIcon, SquareIcon,
} from 'lucide-react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { conductorColor } from '@shared/conductorColor';
import { closeActionOf, CLOSE_TITLES } from '@shared/closeAction';
import { needsYouTitle, runLabel } from '@shared/needsYou';
import { promptPreview, sessionLabel } from '@shared/promptPreview';
import { cn } from '@/lib/utils';
import type { Project, Worktree } from '@/state/types';
import { closeSession, resumeSession, type CloseArgs } from '@/app/sessionActions';
import { selectInstance } from '@/app/controller';
import { closeSidebarOnMobile } from '@/app/ui';
import { openProjectRemoteDialog } from '@/features/dialogs/api';
import { openCommits } from '@/features/views/api';
import { useHostViews } from '@/state/embed';
import { useHostActiveSid } from './hostActive';
import { dotState, isRunningDot, placeKeyOf, type SessionItem } from './derive';
import { Highlight } from './Highlight';
import { SessionMenu } from './SessionMenu';
import { SlotButton, TimeBadge, TreeRow } from './tree';

/** The owner bar: a 3px left bar in the conductor's colour. */
export function ownerStyle(owner: string | null | undefined): React.CSSProperties | undefined {
  return owner ? ({ '--owner-color': conductorColor(owner) } as React.CSSProperties) : undefined;
}
export const OWNER_BAR = 'shadow-[inset_3px_0_0_var(--owner-color)]';

export function Hint({ label, side, children }: { label: React.ReactNode; side?: 'top' | 'right' | 'bottom' | 'left'; children: React.ReactElement }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side={side} className="max-w-72 whitespace-pre-line">{label}</TooltipContent>
    </Tooltip>
  );
}

// ── Status dot ───────────────────────────────────────────────────────────

type DotProps = {
  status?: string | null; awaitingWake?: boolean; waitingOnJob?: boolean; onRun?: boolean;
  awaitingUser?: string | null; awaitingUserSource?: string | null;
};

/** The status dot's words: its tooltip, and the status part of a row's accessible name. */
export function dotTitle({ status, awaitingWake, waitingOnJob, onRun, awaitingUser = null, awaitingUserSource = null }: DotProps) {
  const d = dotState({ status, awaitingWake, waitingOnJob, onRun, awaitingUser });
  return d.needsYou
    ? needsYouTitle({ status: d.status, awaitingWake, waitingOnJob, onRun, awaitingUser, awaitingUserSource })
    : d.waiting === 'run' ? 'idle — waiting on a program'
    : d.waiting === 'worker' ? 'idle — waiting on a worker'
    : d.waiting === 'job' ? 'idle — waiting on a background job'
    : runLabel(d.status, awaitingWake, waitingOnJob, onRun);
}

export function Dot({ status, awaitingWake, waitingOnJob, onRun, awaitingUser = null, awaitingUserSource = null, unreadRing = false, className }: DotProps & {
  unreadRing?: boolean; className?: string;
}) {
  const d = dotState({ status, awaitingWake, waitingOnJob, onRun, awaitingUser });
  const s = d.status;
  const running = isRunningDot(s);
  const fill = running ? 'bg-success'
    : s === 'spawning' ? 'bg-warning'
    : s === 'crashed' ? 'bg-destructive'
    : s === 'exited' ? 'bg-transparent ring-1 ring-inset ring-destructive/70'
    : s === 'offline' ? 'bg-transparent ring-1 ring-inset ring-muted-foreground/50'
    : d.waiting ? 'bg-info'
    : d.needsYou ? 'bg-warning'
    : 'bg-muted-foreground/45';
  const title = dotTitle({ status, awaitingWake, waitingOnJob, onRun, awaitingUser, awaitingUserSource });
  return (
    <span
      className={cn('relative inline-flex size-2 shrink-0 rounded-full', fill,
        running && !d.needsYou && 'animate-pulse',
        d.needsYou && 'ring-2 ring-warning ring-offset-1 ring-offset-sidebar',
        unreadRing && !d.needsYou && 'ring-2 ring-info ring-offset-1 ring-offset-sidebar',
        className)}
      title={title}
      aria-label={title}
      data-dot={s}
      data-needs-you={d.needsYou || undefined}
    />
  );
}

// ── Small parts ──────────────────────────────────────────────────────────


export function UnreadPill({ n }: { n: number }) {
  if (n <= 0) return null;
  return (
    <span
      className="shrink-0 rounded-full bg-info px-1.5 text-[10px] leading-4 font-semibold text-white tabular-nums"
      title={`${n} new turn${n === 1 ? '' : 's'} since you last viewed this session`}
      data-unread
    >
      {n}
    </span>
  );
}

/** A quiet control's keyboard focus: a ring round its glyph only, inside the row and clear of the parent's rail. */
export const FOCUS_GLYPH = 'outline-none focus-visible:text-foreground [&>svg]:rounded-[3px] focus-visible:[&>svg]:[outline:1.5px_solid_var(--ring)] focus-visible:[&>svg]:[outline-offset:2px]';
/** A quiet row control: a 24px target whose glyph darkens on hover, with no fill, ring or shadow. */
export const ROW_ACTION = `flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition hover:text-foreground focus-visible:opacity-100 ${FOCUS_GLYPH}`;
/** Hover-revealed on pointer devices, always shown on touch and on keyboard focus. */
export const REVEAL = 'opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 [@media(hover:none)]:opacity-100';

export function IconAction({ label, onClick, children, className, side }: {
  label: string; onClick: () => void; children: React.ReactNode; className?: string; side?: 'top' | 'right' | 'bottom' | 'left';
}) {
  return (
    <Hint label={label} side={side}>
      <button
        type="button"
        aria-label={label}
        className={cn(ROW_ACTION, className)}
        onClick={(e) => { e.stopPropagation(); onClick(); }}
      >
        {children}
      </button>
    </Hint>
  );
}

/** A strip entry's stop or archive, its tooltip opening leftward so the panel's edge never clips it. */
export function CloseButton({ args }: { args: CloseArgs }) {
  const action = closeActionOf({ instanceId: args.instanceId ?? null, status: args.status ?? null, persistent: !!args.persistent }) as 'stop' | 'archive';
  return (
    <IconAction label={CLOSE_TITLES[action]} onClick={() => void closeSession(args)} className={REVEAL} side="left">
      {action === 'stop' ? <SquareIcon className="size-3" /> : <ArchiveIcon className="size-3.5" />}
    </IconAction>
  );
}

// ── Session row ──────────────────────────────────────────────────────────

/**
 * A row's accessible name: what identifies and qualifies it, never its ago label, which would change it every minute.
 * Fields join with commas: a status may itself carry ' — ' ('idle — waiting on a worker').
 */
export function rowName(label: string, status: string, stage: string | null, unread: number) {
  return [label, status, stage, unread > 0 ? `${unread} unread` : null].filter(Boolean).join(', ');
}

export function SessionRow({ session, projectName, worktreeName, depth, activeId, unread, owner = null, stage = null, ownerTitle, highlight }: {
  session: SessionItem; projectName: string; worktreeName: string | null; depth: number; activeId: string | null; unread: number;
  /** The owner whose `--owner-color` and `conductor:` tooltip the row carries; null for none. Its bar is the parent's (`TreeKids`). */
  owner?: string | null; stage?: string | null; ownerTitle?: (sid: string) => string; highlight?: string[];
}) {
  const label = sessionLabel(session);
  const status = session.instanceDisplayStatus ?? session.instanceStatus ?? 'offline';
  const live = !!session.instanceId;
  const hostSid = useHostActiveSid();
  const active = (live && session.instanceId === activeId) || (hostSid !== null && session.sessionId === hostSid);
  const title = (session.title ?? '').trim();
  const preview = promptPreview(session.firstPrompt);
  const tooltip = [session.sessionId, title && preview ? preview : null, owner ? `conductor: ${ownerTitle?.(owner) ?? owner}` : null].filter(Boolean).join('\n');
  const showPersist = !session.instancePersistent && live && status !== 'exited' && status !== 'crashed';
  const open = () => {
    if (session.instanceId) selectInstance(session.instanceId, { userGesture: true });
    else void resumeSession({ projectName, worktreeName, sessionId: session.sessionId });
  };
  return (
    <div data-session-row={session.sessionId} data-place={placeKeyOf(projectName, worktreeName)}>
      {/* The row is a pointer target as a whole; its keyboard and assistive-technology target is the open button,
          with the ⋮ beside it, never inside it (a control inside a button is presentational). */}
      <TreeRow
        depth={depth}
        kind="session"
        active={active}
        onOpen={open}
        openTitle={tooltip}
        openLabel={rowName(label, dotTitle({ status, awaitingWake: session.instanceAwaitingWake, waitingOnJob: session.instanceWaitingOnJob, onRun: session.instanceOnRun }), stage, unread)}
        style={ownerStyle(owner)}
        className={cn(
          'text-sm text-muted-foreground hover:text-foreground',
          live && 'text-foreground/90',
          active && 'text-foreground',
          // Selection is the fill and ring; weight marks unread only (docs/features/sessions.md → Selected session).
          unread > 0 && 'font-semibold text-foreground',
        )}
        lead={<Dot status={status} awaitingWake={session.instanceAwaitingWake} waitingOnJob={session.instanceWaitingOnJob} onRun={session.instanceOnRun} />}
        text={
          // Normal rows read warm, conducted rows cool; a normal conducted row stays warm.
          <span className={cn('min-w-[2em] truncate', !title && !preview && 'italic', !session.instancePersistent ? 'text-primary' : session.conducted && 'text-info')}>
            <Highlight text={label} tokens={highlight} />
          </span>
        }
        gutter={<TimeBadge ms={session.lastActivity} unread={unread} />}
        menu={
          <SessionMenu
            persist={showPersist ? { projectName, instanceId: session.instanceId!, preview: label } : null}
            close={{
              projectName, worktreeName, sessionId: session.sessionId, instanceId: session.instanceId ?? null,
              status: session.instanceDisplayStatus ?? session.instanceStatus ?? null, persistent: !!session.instancePersistent,
              preview: label, synthetic: !!session.synthetic,
            }}
          />
        }
        sub={stage && <div className="truncate text-[11px] leading-4 font-normal text-plan" data-stage>{stage}</div>}
      />
    </div>
  );
}

// ── Pills ────────────────────────────────────────────────────────────────

export function Pill({ children, title, className }: { children: React.ReactNode; title?: string; className?: string }) {
  return (
    <span title={title} className={cn('inline-flex shrink-0 items-center gap-0.5 rounded-full bg-muted px-1.5 font-mono text-[10px] leading-4 text-muted-foreground', className)}>
      {children}
    </span>
  );
}

/** ↑ahead ↓behind against a base. */
export function AheadBehind({ ahead, behind, title }: { ahead?: number | null; behind?: number | null; title: string }) {
  if (!(ahead! > 0) && !(behind! > 0)) return null;
  return (
    <Pill title={title} className="text-info">
      {ahead! > 0 && <span>↑{ahead}</span>}
      {behind! > 0 && <span className="text-warning">↓{behind}</span>}
    </Pill>
  );
}

function upstreamTitle(ms: { ahead: number; behind: number; upstream: string }) {
  if (ms.ahead > 0 && ms.behind > 0) return `${ms.ahead} commit(s) ahead of ${ms.upstream}, ${ms.behind} behind — pull (or rebase) then push`;
  if (ms.ahead > 0) return `${ms.ahead} commit(s) ahead of ${ms.upstream} — push to publish`;
  return `${ms.behind} commit(s) behind ${ms.upstream} — pull to catch up`;
}

function worktreeTitle(ms: { ahead: number | null; behind: number | null }, base: string | undefined) {
  if ((ms.ahead ?? 0) > 0 && (ms.behind ?? 0) > 0) return `${ms.ahead} commit(s) ahead of ${base}, ${ms.behind} behind — rebase, then fast-forward`;
  if ((ms.ahead ?? 0) > 0) return `${ms.ahead} commit(s) ahead of ${base} — fast-forward parent to land them`;
  return `${ms.behind} commit(s) behind ${base} — click Sync to catch up`;
}

// ── Project row ──────────────────────────────────────────────────────────

/**
 * A project's tree row: commit history (or a static folder) in its slot, its name and pills, its roll-up, and its ⋮,
 * which the lens passes only where the project's full record resolves. The name is not a control.
 */
export function ProjectRow({ project: p, depth = 0, chevron, rollup, menu, highlight, sticky = false, className }: {
  project: Project; depth?: number; chevron?: React.ReactNode; rollup?: React.ReactNode; menu?: React.ReactNode; highlight?: string[];
  sticky?: boolean; className?: string;
}) {
  const remote = !!p.system && p.system !== 'local';
  const unreachable = (p.systemUnreachable as string | null) || null;
  const ms = p.mergeStatus;
  const systemClickable = remote && !unreachable;
  const hostViews = useHostViews();
  const where = p.remoteId ? `remote '${p.remoteId}' of system '${p.system}'` : `system '${p.system}'`;
  const systemTitle = unreachable
    ?? `This project's tree, git repo and commands live on ${where} at ${p.path}. A worker session runs the claude CLI here and redirects its shell and file tools there.${systemClickable ? ' Click to change which target it is on.' : ''}`;
  return (
    <TreeRow
      depth={depth}
      kind="project"
      sticky={sticky}
      className={className}
      rowProps={{ 'data-project-row': p.name }}
      chevron={chevron}
      lead={p.isGitRepo === true && hostViews ? (
        <SlotButton label="Commit history" onClick={() => { closeSidebarOnMobile(); openCommits(p.name); }}>
          <FolderGit2Icon className="size-4" />
        </SlotButton>
      ) : <FolderIcon className="size-4 text-muted-foreground" />}
      text={
        <>
          <span className="min-w-0 truncate text-sm font-medium" title={p.path}><Highlight text={p.name} tokens={highlight} /></span>
          {ms && ms.upstream && ((ms.ahead ?? 0) > 0 || (ms.behind ?? 0) > 0) && (
            <AheadBehind ahead={ms.ahead} behind={ms.behind} title={upstreamTitle(ms as any)} />
          )}
          {p.unbornHead && <Pill title="No commits yet — make a first commit to enable worktrees">no commits</Pill>}
          {p.gitRefusal && <Pill title={p.gitRefusal} className="bg-destructive/12 text-destructive">dubious ownership</Pill>}
          {p.notRefreshed && <Pill title={p.notRefreshed} className="text-warning">not refreshed</Pill>}
          {(remote || unreachable) && (
            systemClickable ? (
              <Hint label={systemTitle}>
                <button
                  type="button"
                  onClick={(e) => { e.stopPropagation(); openProjectRemoteDialog(p); }}
                  className="inline-flex max-w-24 shrink-0 items-center gap-1 rounded-full bg-info/12 px-1.5 font-mono text-[10px] leading-4 text-info hover:bg-info/20"
                  data-system-pill
                >
                  <ServerIcon className="size-3 shrink-0" /><span className="truncate">{p.remoteId ? `${p.system}/${p.remoteId}` : p.system}</span>
                </button>
              </Hint>
            ) : (
              <Pill title={systemTitle} className={cn('max-w-24', unreachable ? 'bg-destructive/12 text-destructive' : 'bg-info/12 text-info')}>
                {unreachable ? <ServerOffIcon className="size-3 shrink-0" /> : <ServerIcon className="size-3 shrink-0" />}
                <span className="truncate" data-system-pill>{p.remoteId ? `${p.system}/${p.remoteId}` : p.system || 'unknown system'}</span>
              </Pill>
            )
          )}
        </>
      }
      gutter={rollup}
      menu={menu}
    />
  );
}

// ── Worktree row ─────────────────────────────────────────────────────────

/**
 * A worktree's tree row: commit history in its slot (an empty slot without host views), its name, ahead/behind, lock and
 * base, its roll-up, and its ⋮, which the lens passes only where the project lists the worktree.
 */
export function WorktreeHead({ project, wt, depth, owner = null, ownerTitle, dim = false, chevron, rollup, menu, highlight }: {
  project: string; wt: Worktree; depth: number; owner?: string | null; ownerTitle?: (sid: string) => string; dim?: boolean;
  chevron?: React.ReactNode; rollup?: React.ReactNode; menu?: React.ReactNode; highlight?: string[];
}) {
  const ms = wt.mergeStatus;
  const hostViews = useHostViews();
  return (
    <TreeRow
      depth={depth}
      kind="worktree"
      dim={dim}
      style={ownerStyle(owner)}
      rowProps={{ 'data-worktree-row': wt.worktreeName, title: owner ? `conductor: ${ownerTitle?.(owner) ?? owner}` : undefined }}
      chevron={chevron}
      lead={hostViews ? (
        <SlotButton label="Commit history" onClick={() => { closeSidebarOnMobile(); openCommits(project, wt.worktreeName); }}>
          <GitBranchIcon className="size-3.5" />
        </SlotButton>
      ) : null}
      text={
        <>
          <span className="max-w-[75%] shrink-0 truncate font-mono text-xs" title={`${wt.branch ?? ''}\nfrom ${wt.baseBranch} @ ${wt.baseSha?.slice(0, 12) ?? '?'}`}>
            <Highlight text={wt.worktreeName} tokens={highlight} />
          </span>
          {ms && <AheadBehind ahead={ms.ahead} behind={ms.behind} title={worktreeTitle(ms, wt.baseBranch)} />}
          {wt.locked === true && (
            <span title="Locked against merging and against deletion by agents — unlock from its commit history" className="shrink-0 text-warning">
              <LockIcon className="size-3" />
            </span>
          )}
          <span className="min-w-0 truncate text-[11px] whitespace-nowrap text-muted-foreground">← {wt.baseBranch}</span>
        </>
      }
      gutter={rollup}
      menu={menu}
    />
  );
}
