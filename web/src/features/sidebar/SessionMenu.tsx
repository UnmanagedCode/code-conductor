import { ArchiveIcon, ArrowUpIcon, SquareIcon } from 'lucide-react';
import { closeActionOf, CLOSE_TITLES } from '@shared/closeAction';
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu';
import { closeSession, persistSession, type CloseArgs } from '@/app/sessionActions';
import { RowMenu } from './RowMenu';

/**
 * A session row's ⋮, the same in both lenses: Make persistent (a live normal session that has not exited or crashed),
 * then its close action (Stop for a live persistent session, else Archive).
 */
export function SessionMenu({ close, persist }: {
  close: CloseArgs;
  /** Make persistent's arguments, when it applies. */
  persist: { projectName: string; instanceId: string; preview: string } | null;
}) {
  const action = closeActionOf({ instanceId: close.instanceId ?? null, status: close.status ?? null, persistent: !!close.persistent });
  return (
    <RowMenu label="Session menu">
      {persist && (
        <>
          <DropdownMenuItem onSelect={() => void persistSession(persist)}><ArrowUpIcon />Make persistent</DropdownMenuItem>
          <DropdownMenuSeparator />
        </>
      )}
      <DropdownMenuItem onSelect={() => void closeSession(close)}>
        {action === 'stop' ? <SquareIcon /> : <ArchiveIcon />}{CLOSE_TITLES[action]}
      </DropdownMenuItem>
    </RowMenu>
  );
}
