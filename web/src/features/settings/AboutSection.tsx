import * as React from 'react';
import { ExternalLinkIcon, RefreshCwIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { LogoLockup } from '@/components/logo/Logo';
import { performRestart } from '@/features/sidebar/restart';
import { createStore, useStore } from '@/state/createStore';
import { SettingsCard, Status, LogBox, type StatusLine } from './ui';
import { ClaudeUpdateCard } from './ClaudeUpdateCard';
import { ApiError } from '@shared/http';
import { loadPlugins, pluginsStore, useUpdateAllPlugins } from './PluginsSection';
import { setupFailed } from './pluginLogic';
import { openSettings } from '@/features/views/api';
import { json, errText, streamAction, capLog } from './api';
import type { ServerRestartState } from '@shared/wireRows';

export type SelfUpdateStatus = { version?: string; upstream?: string | null; ahead?: number | null; behind?: number | null; canCheck?: boolean; diverged?: boolean; updateAvailable?: boolean; restart: ServerRestartState };

/** The version line and whether an Update button is offered. */
export function describeUpdate(d: Omit<SelfUpdateStatus, 'restart'>): { text: string; canUpdate: boolean } {
  const v = d.version ? `v${d.version}` : 'version unknown';
  if (!d.canCheck) return { text: `${v} · can't check for updates (this copy doesn't follow a remote branch)`, canUpdate: false };
  if (d.diverged) return { text: `${v} · can't update automatically: this copy is ${d.ahead} ahead, ${d.behind} behind ${d.upstream}`, canUpdate: false };
  if (d.updateAvailable) {
    const n = d.behind ?? 0;
    return { text: `${v} · update available (${n} commit${n === 1 ? '' : 's'}${d.upstream ? ` behind ${d.upstream}` : ''})`, canUpdate: true };
  }
  return { text: `${v} · up to date`, canUpdate: false };
}

// The running self-update lives at module scope, not in the section: the pull
// keeps streaming after About is left, and a remounted section must show it and
// offer no second Update.
export const selfUpdateStore = createStore<{ line: StatusLine; canUpdate: boolean; updating: boolean; label: string; log: string; restart: ServerRestartState | null }>({
  line: { text: 'Checking for updates…' }, canUpdate: false, updating: false, label: 'Update', log: '', restart: null,
});

const WRAP = 'h-auto min-w-0 py-1.5 text-left whitespace-normal';

export function AboutSection() {
  const { line, canUpdate, updating, label, log, restart: restartState } = useStore(selfUpdateStore, (s) => s);
  const plugins = useUpdateAllPlugins();
  const showPlugins = plugins.updatable > 0 || plugins.progress !== null;
  const incompleteSetups = useStore(pluginsStore, (s) => (s.rows || []).filter(setupFailed).length);

  React.useEffect(() => { void loadPlugins(false); }, []);

  React.useEffect(() => {
    if (selfUpdateStore.get().updating) return;
    selfUpdateStore.set({ line: { text: 'Checking for updates…' }, canUpdate: false, label: 'Update', log: '', restart: null });
    json<SelfUpdateStatus>('/api/settings/self-update')
      .then((d) => { const r = describeUpdate(d); selfUpdateStore.set({ line: { text: r.text }, canUpdate: r.canUpdate, restart: d.restart }); })
      .catch((e) => selfUpdateStore.set({ line: { text: `Failed to check for updates: ${errText(e)}`, tone: 'error' } }));
  }, []);

  async function update() {
    if (selfUpdateStore.get().updating) return;
    selfUpdateStore.set({ updating: true, label: 'Updating…', line: { text: 'Updating cc…' }, log: '' });
    try {
      const result = await streamAction('/api/settings/self-update', (t) => selfUpdateStore.set({ log: capLog(selfUpdateStore.get().log, t) }));
      if (result?.npm && !result.npm.ok) {
        // A refusal (a linked node_modules) never ran npm: its own message says what to do.
        const text = result.npm.ran === false && result.npm.error
          ? `The update was pulled but its dependencies were not installed: ${result.npm.error}`
          : 'The update was downloaded, but npm install failed. Fix that and press Retry before you restart cc.';
        selfUpdateStore.set({ line: { text, tone: 'error' } });
        if (result.npm.tail) selfUpdateStore.set({ log: result.npm.tail });
        selfUpdateStore.set({ label: 'Retry', updating: false });
        return;
      }
      selfUpdateStore.set({ line: { text: 'Update applied. Restarting…', tone: 'ok' } });
      const restart = await performRestart({ autoContinue: true });
      if (!restart.ok) {
        // The pull landed but this process keeps serving the version it booted.
        selfUpdateStore.set({
          line: { text: `Updated, but the restart was refused: ${restart.error}. cc is still running the previous version; fix it and restart.`, tone: 'error' },
          updating: false, canUpdate: false, label: 'Update',
        });
        if (restart.tail) selfUpdateStore.set({ log: restart.tail });
      }
    } catch (e) {
      selfUpdateStore.set({ line: { text: `Update failed: ${errText(e)}`, tone: 'error' } });
      if (e instanceof ApiError && e.tail) selfUpdateStore.set({ log: e.tail });
      selfUpdateStore.set({ label: 'Update', updating: false });
    }
  }

  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <h2><LogoLockup className="block h-auto w-64 max-w-full" /></h2>
        <p className="text-sm text-muted-foreground">Run and follow many Claude Code sessions across your projects from one browser tab.</p>
      </div>
      <SettingsCard
        title="Version"
        // A narrow column lets the action shrink and its buttons wrap their labels, instead of overflowing.
        actionClassName="min-w-0 shrink"
        action={(canUpdate || showPlugins) && (
          <div className="flex flex-col items-end gap-2 @md:flex-row">
            {canUpdate && <Button size="sm" className={WRAP} disabled={updating} onClick={() => void update()}><RefreshCwIcon className={updating ? 'animate-spin' : undefined} /> {label}</Button>}
            {showPlugins && (
              <Button size="sm" className={WRAP} disabled={plugins.locked} onClick={plugins.run}>
                <RefreshCwIcon className={plugins.progress ? 'animate-spin' : undefined} /> {plugins.progress ?? `Update plugins (${plugins.updatable})`}
              </Button>
            )}
          </div>
        )}
      >
        <Status text={line.text} tone={line.tone ?? 'muted'} />
        {restartState?.state === 'needed' && (
          <p role="note" className="text-sm text-muted-foreground">
            Newer code is ready (<code>{restartState.head.slice(0, 7)}</code>). Restart cc from the power menu in the sidebar to use it.
          </p>
        )}
        {incompleteSetups > 0 && (
          <p role="note" className="text-sm text-destructive">
            Setup is not complete for {incompleteSetups} plugin{incompleteSetups === 1 ? '' : 's'}. Run {incompleteSetups === 1 ? 'it' : 'them'} again in{' '}
            <a className="font-medium underline" href="#settings/plugins" onClick={(e) => { e.preventDefault(); openSettings('plugins'); }}>Settings → Plugins</a>.
          </p>
        )}
        <LogBox text={log} />
      </SettingsCard>
      <ClaudeUpdateCard />
      <SettingsCard title="License">
        <div className="max-w-[70ch] space-y-3 text-sm leading-relaxed text-muted-foreground" data-testid="legal-notice">
          <p>Copyright © 2026 UnmanagedCode.</p>
          <p>
            Licensed under the{' '}
            <a className="font-medium text-primary hover:underline" href="https://www.gnu.org/licenses/agpl-3.0.html" target="_blank" rel="noopener noreferrer">GNU Affero General Public License v3.0 (AGPL-3.0)</a>.
          </p>
          <p>
            Source code:{' '}
            <a className="inline-flex max-w-full items-center gap-1 font-medium break-all text-primary hover:underline" href="https://github.com/UnmanagedCode/code-conductor" target="_blank" rel="noopener noreferrer">
              github.com/UnmanagedCode/code-conductor <ExternalLinkIcon className="size-3.5" />
            </a>
          </p>
          <p>This program is free software: you may redistribute and/or modify it under the terms of the AGPL-3.0. If you run a modified version on a network server, §13 requires you to offer its users access to the corresponding source.</p>
        </div>
      </SettingsCard>
    </div>
  );
}
