import { ArchiveIcon, ArrowUpIcon, FolderInputIcon, PauseIcon, PlayIcon, PlusIcon, SquareIcon } from 'lucide-react';
import { CONDUCT_PROJECT, isLiveConductor, type ConductorRow } from '@shared/conductors';
import { closeActionOf, CLOSE_TITLES } from '@shared/closeAction';
import { conductorScope, isParked, OTHER_SCOPE } from '@shared/topics';
import {
  DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator,
  DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger,
} from '@/components/ui/dropdown-menu';
import { closeSession, persistSession, type CloseArgs } from '@/app/sessionActions';
import { openTopicDialog } from '@/features/dialogs/api';
import { moveToTopic, setParked, topicForScope } from '@/features/topics';
import { TopicBadge } from '@/features/topics/TopicBadge';
import { RowMenu } from './RowMenu';
import type { SidebarModel } from './useSidebarModel';

/** Which Conductor menu items apply to `c`. */
function conductorMenuItems(c: ConductorRow, nested: boolean) {
  return {
    canMove: !nested,
    canPark: !nested,
    canPersist: isLiveConductor(c) && !c.instancePersistent,
    canClose: !c.live,
  };
}

/** Whether `c`'s row has a Conductor menu at all: the caller decides on it, so a row without one keeps the ⋮ column. */
export function hasConductorMenu(c: ConductorRow, nested: boolean): boolean {
  return Object.values(conductorMenuItems(c, nested)).some(Boolean);
}

/**
 * A conductor row's ⋮: Move to topic (ending in New topic…) and Park/Unpark (a top-level conductor only),
 * Make persistent (a live normal conductor), and the close action (an inactive conductor). None when nothing applies.
 */
export function ConductorMenu({ m, c, label, nested }: { m: SidebarModel; c: ConductorRow; label: string; nested: boolean }) {
  const sid = c.sessionId;
  const { canMove, canPark, canPersist, canClose } = conductorMenuItems(c, nested);
  if (!hasConductorMenu(c, nested)) return null;
  const parked = isParked(m.topics, sid);
  const status = c.instanceDisplayStatus ?? c.instanceStatus;
  const closeArgs: CloseArgs = {
    projectName: CONDUCT_PROJECT, worktreeName: null, sessionId: sid, instanceId: c.instanceId,
    status, persistent: c.instancePersistent, preview: label, synthetic: !c.onDisk,
  };
  const closeAction = closeActionOf({ instanceId: c.instanceId, status, persistent: c.instancePersistent });
  return (
    <RowMenu label="Conductor menu">
      {canMove && (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger><FolderInputIcon />Move to topic</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-56">
            {m.topics.topics.length > 0 && (
              <>
                <DropdownMenuRadioGroup value={conductorScope(m.topics, sid)} onValueChange={(key) => void moveToTopic(sid, topicForScope(key))}>
                  {m.topics.topics.map((t) => (
                    <DropdownMenuRadioItem key={t.id} value={t.id}>
                      <TopicBadge topic={t} className="size-4 shrink-0 text-[7px]" />
                      <span className="min-w-0 break-words">{t.name}</span>
                    </DropdownMenuRadioItem>
                  ))}
                  <DropdownMenuRadioItem value={OTHER_SCOPE}>
                    <TopicBadge topic="other" className="size-4 shrink-0 text-[7px]" />Other
                  </DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
                <DropdownMenuSeparator />
              </>
            )}
            <DropdownMenuItem onSelect={() => openTopicDialog(null, sid)}><PlusIcon />New topic…</DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      )}
      {canPark && (
        <DropdownMenuItem onSelect={() => void setParked(sid, !parked)}>
          {parked ? <><PlayIcon />Unpark</> : <><PauseIcon />Park</>}
        </DropdownMenuItem>
      )}
      {canPersist && (
        <DropdownMenuItem onSelect={() => void persistSession({ projectName: CONDUCT_PROJECT, instanceId: c.instanceId as string, preview: label })}>
          <ArrowUpIcon />Make persistent
        </DropdownMenuItem>
      )}
      {canClose && (
        <>
          {(canMove || canPark || canPersist) && <DropdownMenuSeparator />}
          <DropdownMenuItem onSelect={() => void closeSession(closeArgs)}>
            {closeAction === 'stop' ? <SquareIcon /> : <ArchiveIcon />}{CLOSE_TITLES[closeAction]}
          </DropdownMenuItem>
        </>
      )}
    </RowMenu>
  );
}
