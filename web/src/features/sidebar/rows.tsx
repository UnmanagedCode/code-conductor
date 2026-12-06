import * as React from 'react';
import {
  ArrowUpIcon, FolderGit2Icon, FolderIcon, GitBranchIcon, LockIcon, ServerIcon,
  ServerOffIcon, ArchiveIcon, SquareIcon,
} from 'lucide-react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { conductorColor } from '@shared/conductorColor';
import { closeActionOf, CLOSE_TITLES } from '@shared/closeAction';
import { needsYouTitle, runLabel } from '@shared/needsYou';
import { promptPreview, sessionLabel } from '@shared/promptPreview';
import { formatAgo } from '@/lib/time';
import { cn } from '@/lib/utils';
import type { Project, Worktree } from '@/state/types';
import { closeSession, persistSession, resumeSession, type CloseArgs } from '@/app/sessionActions';
import { selectInstance } from '@/app/controller';
import { closeSidebarOnMobile } from '@/app/ui';
import { openProjectRemoteDialog } from '@/features/dialogs/api';
import { openCommits } from '@/features/views/api';
import { useHostViews } from '@/state/embed';
import { useHostActiveSid } from './hostActive';
import { dotState, isRunningDot, type SessionItem } from './derive';
import { useAgoTick } from './state';
import { Highlight } from './Highlight';

/** The owner bar: a 3px left bar in the conductor's colour. */
export function ownerStyle(owner: string | null | undefined): React.CSSProperties | undefined {
  return owner ? ({ '--owner-color': conductorColor(owner) } as React.CSSProperties) : undefined;
}
export const OWNER_BAR = 'shadow-[inset_3px_0_0_var(--owner-color)]';
/** The rail a nested group hangs on, in both lenses; its line sits under the parent row's icon. */
export const RAIL = 'ml-3 border-l border-sidebar-border pl-0.5';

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
  status?: string | null; awaitingWake?: boolean; waitingOnJob?: boolean;
  awaitingUser?: string | null; awaitingUserSource?: string | null;
};

/** The status dot's words: its tooltip, and the status part of a row's accessible name. */
export function dotTitle({ status, awaitingWake, waitingOnJob, awaitingUser = null, awaitingUserSource = null }: DotProps) {
  const d = dotState({ status, awaitingWake, waitingOnJob, awaitingUser });
  return d.needsYou
    ? needsYouTitle({ status: d.status, awaitingWake, waitingOnJob, awaitingUser, awaitingUserSource })
    : d.waiting === 'worker' ? 'idle — waiting on a worker'
    : d.waiting === 'job' ? 'idle — waiting on a background job'
    : runLabel(d.status, awaitingWake, waitingOnJob);
}

export function Dot({ status, awaitingWake, waitingOnJob, awaitingUser = null, awaitingUserSource = null, unreadRing = false, className }: DotProps & {
  unreadRing?: boolean; className?: string;
}) {
  const d = dotState({ status, awaitingWake, waitingOnJob, awaitingUser });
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
  const title = dotTitle({ status, awaitingWake, waitingOnJob, awaitingUser, awaitingUserSource });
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

export function Ago({ ms, className }: { ms?: number | null; className?: string }) {
  useAgoTick();
  return <span className={cn('shrink-0 text-[11px] text-muted-foreground tabular-nums', className)} data-ago>{formatAgo(ms ?? 0)}</span>;
}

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

export function IconAction({ label, onClick, children, className }: { label: string; onClick: () => void; children: React.ReactNode; className?: string }) {
  return (
    <Hint label={label}>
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

export function PersistButton({ getArgs }: { getArgs: () => { projectName: string; instanceId: string; preview?: string | null } }) {
  return (
    <IconAction label="Make persistent" onClick={() => void persistSession(getArgs())} className="text-primary">
      <ArrowUpIcon className="size-3.5" />
    </IconAction>
  );
}

export function CloseButton({ args }: { args: CloseArgs }) {
  const action = closeActionOf({ instanceId: args.instanceId ?? null, status: args.status ?? null, persistent: !!args.persistent }) as 'stop' | 'archive';
  return (
    <IconAction label={CLOSE_TITLES[action]} onClick={() => void closeSession(args)} className={REVEAL}>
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

export function SessionRow({ session, projectName, worktreeName, activeId, unread, owner = null, showDelete = true, stage = null, ownerTitle, highlight }: {
  session: SessionItem; projectName: string; worktreeName: string | null; activeId: string | null; unread: number;
  /** The owner whose colour bar and `conductor:` tooltip the row carries; null for none. */
  owner?: string | null; showDelete?: boolean; stage?: string | null; ownerTitle?: (sid: string) => string; highlight?: string[];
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
    <li className="group/row relative" data-session-row={session.sessionId}>
      {/* The row is a pointer target as a whole; its keyboard and assistive-technology target is the button,
          with the actions beside it, never inside it (a control inside a button is presentational). */}
      <div
        onClick={open}
        style={ownerStyle(owner)}
        data-row
        data-active={active || undefined}
        className={cn(
          'flex min-h-8 cursor-pointer items-center gap-2 rounded-md pr-1 text-sm text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground has-[>[data-row-open]:focus-visible]:ring-2 has-[>[data-row-open]:focus-visible]:ring-ring',
          live && 'text-foreground/90',
          active && 'bg-sidebar-accent text-foreground ring-1 ring-border',
          // Selection is the fill and ring above; weight marks unread only (docs/features/sessions.md → Selected session).
          unread > 0 && 'font-semibold text-foreground',
          owner && OWNER_BAR,
        )}
      >
        {/* No handler of its own: Enter and Space click it, and the click bubbles to the row's. */}
        <button
          type="button"
          title={tooltip}
          aria-label={rowName(label, dotTitle({ status, awaitingWake: session.instanceAwaitingWake, waitingOnJob: session.instanceWaitingOnJob }), stage, unread)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 self-stretch py-1 pl-2 text-left outline-none"
          data-row-open
        >
          <Dot status={status} awaitingWake={session.instanceAwaitingWake} waitingOnJob={session.instanceWaitingOnJob} />
          <span className="flex min-w-[2em] flex-1 flex-col">
            {/* Normal rows read warm, conducted rows cool; a normal conducted row stays warm. */}
            <span className={cn('truncate', !title && !preview && 'italic', !session.instancePersistent ? 'text-primary' : (session as any).conducted && 'text-info')}><Highlight text={label} tokens={highlight} /></span>
            {stage && <span className="truncate text-[11px] font-normal text-plan" data-stage>{stage}</span>}
          </span>
          <Ago ms={session.lastActivity} />
          <UnreadPill n={unread} />
        </button>
        {showPersist && <PersistButton getArgs={() => ({ projectName, instanceId: session.instanceId!, preview: label })} />}
        {showDelete && (
          <CloseButton args={{
            projectName, worktreeName, sessionId: session.sessionId, instanceId: session.instanceId ?? null,
            status: session.instanceDisplayStatus ?? session.instanceStatus ?? null, persistent: !!session.instancePersistent,
            preview: label, synthetic: !!session.synthetic,
          }} />
        )}
      </div>
    </li>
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

/** A project's sidebar row; `menu` is its ⋮, which the lens passes only where the project's full record resolves. */
export function ProjectRow({ project: p, liveCount = 0, meta, menu, highlight }: {
  project: Project; liveCount?: number; meta?: React.ReactNode; menu?: React.ReactNode; highlight?: string[];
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
    <div className="group/row flex min-h-8 items-center gap-1 rounded-md pr-1 hover:bg-sidebar-accent" data-project-row={p.name}>
      {p.isGitRepo === true && hostViews ? (
        <IconAction label="Commit history" onClick={() => { closeSidebarOnMobile(); openCommits(p.name); }}>
          <FolderGit2Icon className="size-4" />
        </IconAction>
      ) : (
        <span className="flex size-6 shrink-0 items-center justify-center text-muted-foreground"><FolderIcon className="size-4" /></span>
      )}
      <span className="min-w-0 flex-1 truncate text-sm font-medium" title={p.path}><Highlight text={p.name} tokens={highlight} /></span>
      {ms && ms.upstream && ((ms.ahead ?? 0) > 0 || (ms.behind ?? 0) > 0) && (
        <AheadBehind ahead={ms.ahead} behind={ms.behind} title={upstreamTitle(ms as any)} />
      )}
      {p.unbornHead && <Pill title="No commits yet — make a first commit to enable worktrees">no commits</Pill>}
      {p.gitRefusal && <Pill title={p.gitRefusal} className="bg-destructive/12 text-destructive">dubious ownership</Pill>}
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
      {meta}
      {liveCount > 0 && <span className="size-1.5 shrink-0 rounded-full bg-success" title={`${liveCount} live`} />}
      {menu}
    </div>
  );
}

// ── Worktree head ────────────────────────────────────────────────────────

/** A worktree's sidebar row; `menu` is its ⋮, which the lens passes only where the project lists the worktree. */
export function WorktreeHead({ project, wt, owner = null, ownerTitle, dim = false, chevron, menu, highlight }: {
  project: string; wt: Worktree; owner?: string | null; ownerTitle?: (sid: string) => string; dim?: boolean; chevron?: React.ReactNode; menu?: React.ReactNode; highlight?: string[];
}) {
  const ms = wt.mergeStatus;
  const hostViews = useHostViews();
  return (
    <div
      className={cn('group/row flex min-h-8 items-center gap-1 rounded-md pr-1 hover:bg-sidebar-accent', owner && OWNER_BAR, dim && 'opacity-70')}
      style={ownerStyle(owner)}
      title={owner ? `conductor: ${ownerTitle?.(owner) ?? owner}` : undefined}
      data-worktree-row={wt.worktreeName}
    >
      {chevron}
      {hostViews ? (
        <IconAction label="Commit history" onClick={() => { closeSidebarOnMobile(); openCommits(project, wt.worktreeName); }}>
          <GitBranchIcon className="size-3.5" />
        </IconAction>
      ) : null}
      <span className="min-w-0 truncate font-mono text-xs" title={`${wt.branch ?? ''}\nfrom ${wt.baseBranch} @ ${wt.baseSha?.slice(0, 12) ?? '?'}`}>
        <Highlight text={wt.worktreeName} tokens={highlight} />
      </span>
      {ms && <AheadBehind ahead={ms.ahead} behind={ms.behind} title={worktreeTitle(ms, wt.baseBranch)} />}
      {wt.locked === true && (
        <span title="Locked against merging and against deletion by agents — unlock from its commit history" className="shrink-0 text-warning">
          <LockIcon className="size-3" />
        </span>
      )}
      <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">← {wt.baseBranch}</span>
      {menu}
    </div>
  );
}
