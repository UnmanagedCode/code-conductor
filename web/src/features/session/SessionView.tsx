import * as React from 'react';
import { MenuIcon, SparklesIcon, FolderPlusIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { LogoMark } from '@/components/logo/Logo';
import { useStore } from '@/state/createStore';
import { appStore, activeInstance } from '@/state/app';
import { uiStore } from '@/app/ui';
import { useSessionColumn } from '@/app/sessionWidth';
import { on } from '@/app/events';
import { ConversationView } from '@/conversation/ConversationView';
import { TRANSCRIPT_PLACEHOLDER } from '@/conversation/placeholder';
import { Composer, type ComposerHandle } from '@/features/composer/Composer';
import { openNewProjectDialog } from '@/features/dialogs/api';
import { startConducting } from '@/features/dialogs/conduct';
import { SessionWidthHandles } from './SessionWidthHandles';
import { SessionHeader } from './SessionHeader';
import { LandingMark } from './LandingMark';
import { BackgroundRunLines, SubagentPanel, TaskPanel, TurnIndicator } from './SessionPanels';
import { UsageChip } from './UsageChip';
import { EndedBanner } from './EndedBanner';
import { focusPromptAfterSelect, promptBox } from './promptFocus';
import { useSessionViewOnly, useViewOnly } from '@/state/viewOnly';
import { useFocusMode } from '@/state/focus';

/** The logo whose cursor blinks while the socket is open and holds still while it (re)connects. */
function LiveMark({ className }: { className?: string }) {
  const connected = useStore(appStore, (s) => s.connection === 'open');
  return <LogoMark blink={connected} className={className} />;
}

function EmptyState() {
  const viewOnly = useViewOnly();
  const focus = useFocusMode();
  return (
    <div className="flex h-full flex-col items-center justify-center gap-6 p-6 text-center" data-empty-state>
      <LandingMark className="size-32" />
      <div className="space-y-2">
        <h2 className="text-2xl font-semibold tracking-tight text-balance">Ready when you are, maestro</h2>
        <p className="mx-auto max-w-md text-muted-foreground">
          {focus
            ? 'Waiting for the session to start.'
            : 'Pick a session from the sidebar, start one in a project, or let a conductor orchestrate several agents for you.'}
        </p>
      </div>
      {!viewOnly && !focus && (
        <div className="flex flex-wrap justify-center gap-2">
          <Button onClick={() => void startConducting()}><SparklesIcon /> Start conducting</Button>
          <Button variant="outline" onClick={openNewProjectDialog}><FolderPlusIcon /> New project</Button>
        </div>
      )}
    </div>
  );
}

export function SessionView() {
  const inst = useStore(appStore, activeInstance);
  // The Composer is this session's own control: live on the interactive session under `--ui interact`.
  const viewOnly = useSessionViewOnly(inst?.sessionId ?? null);
  const focus = useFocusMode();
  const column = useSessionColumn();
  const composerRef = React.useRef<ComposerHandle>(null);

  // Focus the prompt after the user picks a session — not on page-load restores,
  // touch devices (the keyboard would cover the transcript), or behind a dialog.
  React.useEffect(() => on('select', ({ userGesture }) => {
    if (userGesture !== true) return;
    // After the newly selected session's composer has rendered.
    requestAnimationFrame(() => focusPromptAfterSelect(userGesture, promptBox()));
  }), []);

  const openSidebar = () => uiStore.set({ sidebarOpen: true });

  if (!inst) {
    return (
      <main className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-(--header-height) shrink-0 items-center px-3 md:hidden">
          {!focus && <Button variant="ghost" size="icon-sm" aria-label="Open sidebar" onClick={openSidebar}><MenuIcon /></Button>}
        </div>
        <EmptyState />
      </main>
    );
  }

  return (
    <main className="flex min-w-0 flex-1 flex-col">
      {/* Keyed: another session gets a fresh header, so an open ⋮ closes and swipe tracking re-attaches. */}
      <SessionHeader key={inst.id} inst={inst} onMenu={openSidebar} />
      <div data-session-body className="relative flex min-h-0 flex-1 flex-col">
        <ConversationView
          empty={
            <div className={TRANSCRIPT_PLACEHOLDER}>
              <LiveMark className="size-24" />
              <p>{inst.ended ? 'This session has no messages to show.' : 'No messages yet. Send a prompt to start.'}</p>
            </div>
          }
        />
        <div {...column} className="mx-auto w-full space-y-2 px-3 pb-[max(env(safe-area-inset-bottom,0px),0.75rem)] md:px-6">
          <TaskPanel inst={inst} />
          <SubagentPanel inst={inst} />
          <BackgroundRunLines inst={inst} />
          <TurnIndicator inst={inst} />
          {inst.ended && <EndedBanner inst={inst} />}
          {!viewOnly && <Composer ref={composerRef} inst={inst} usageSlot={<UsageChip inst={inst} />} />}
        </div>
        <SessionWidthHandles />
      </div>
    </main>
  );
}

