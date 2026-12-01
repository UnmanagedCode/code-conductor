// New session in a project: capability tier, Plan/Code, and advanced options
// (effort, thinking, worktree, persistent, debug). Sends a `tier` — never a model or
// backend — so the server resolves the tier's binding at spawn time. After a
// successful spawn, a postWorktreeCreate hook that ran, was skipped or errored
// is reported in place; the dialog closes when no hook exists.
import * as React from 'react';
import { ChevronRightIcon, GitBranchIcon, LoaderCircleIcon, SparklesIcon, TerminalIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useSignal, useStore } from '@/state/createStore';
import { appStore } from '@/state/app';
import type { Instance, PostWorktreeHook } from '@/state/types';
import { apiFetch } from '@shared/http';
import {
  backendIdOf, CLAUDE_BACKEND, getActiveDefaultSpawnTier, getActiveTierBackend, getActiveTierEffort, getActiveTierEnabled,
  getEffortLevels, getTierLabel, getTierList, getVersionLabel,
} from '@shared/models';
import { modelsSignal } from '@/app/models';
import { refreshInstances, refreshProjects, selectInstance } from '@/app/controller';
import { beginGesture, gestureOvertaken } from '@/app/gestures';
import { hookResultLabel } from '@/app/hookResult';
import { hookFailed } from '@shared/worktreeHook';
import { cn } from '@/lib/utils';
import { closeDialog, dialogStore } from './api';
import { FormError } from './FormError';
import { useOpenKey } from './useOpenKey';

const DEFAULT_EFFORT = '__default__';

const TONE_CLASS = { warning: 'text-warning', success: 'text-success', neutral: 'text-muted-foreground' } as const;

/** The tier a new session starts on: the default spawn tier if enabled, else the first enabled one. */
export function defaultSpawnTier(): string {
  const d = getActiveDefaultSpawnTier();
  if (getActiveTierEnabled(d)) return d;
  for (const t of ['balanced', 'fast', 'powerful', 'frontier']) if (getActiveTierEnabled(t)) return t;
  return 'balanced';
}

/** Tiers offered: the enabled ones; when every tier is off, the fallback tier alone. */
export function visibleTiers(): string[] {
  const tiers = getTierList();
  const on = tiers.filter((t) => getActiveTierEnabled(t));
  return on.length ? on : [defaultSpawnTier()];
}

function tierSublabel(tier: string) {
  const b = getActiveTierBackend(tier);
  return backendIdOf(b) !== CLAUDE_BACKEND ? b.model : getVersionLabel(b.model);
}

function SpawnBody({ project, worktreeIntent }: { project: string; worktreeIntent: string | null }) {
  useSignal(modelsSignal);
  const proj = useStore(appStore, (s) => s.projects.find((p) => p.name === project));
  const [tier, setTier] = React.useState(defaultSpawnTier);
  const [mode, setMode] = React.useState<'bypassPermissions' | 'plan'>('bypassPermissions');
  const [effort, setEffort] = React.useState(DEFAULT_EFFORT);
  const [thinking, setThinking] = React.useState('adaptive');
  const [worktree, setWorktree] = React.useState(!!worktreeIntent);
  const [persistent, setPersistent] = React.useState(!!worktreeIntent);
  const [debug, setDebug] = React.useState(false);
  const debugTouched = React.useRef(false);
  const [advanced, setAdvanced] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [hook, setHook] = React.useState<PostWorktreeHook | null>(null);

  const tiers = visibleTiers();
  // A tier disabled in Settings while the dialog is open falls back to the default.
  React.useEffect(() => {
    if (!getActiveTierEnabled(tier)) setTier(defaultSpawnTier());
  });

  React.useEffect(() => {
    let live = true;
    apiFetch<{ debugByDefault?: boolean } | null>('/api/settings/spawn')
      // A tick made before the default arrives is the user's answer; the late default must not overwrite it.
      .then((d) => { if (live && !debugTouched.current) setDebug(!!d?.debugByDefault); })
      .catch(() => { /* leave unchecked */ });
    return () => { live = false; };
  }, []);

  const isGit = !!proj?.isGitRepo;
  const unborn = !!proj?.unbornHead;
  const worktreeHint = worktreeIntent
    ? `Spawns into the existing worktree ${worktreeIntent}.`
    : !isGit ? 'The project is not a git repo. Run git init first to use worktrees.'
    : unborn ? 'The project has no commits yet. Make a first commit to use worktrees.'
    : 'Creates a sibling worktree branched off the current HEAD.';

  async function spawn() {
    if (busy || hook) return;
    const gesture = beginGesture();
    setBusy(true);
    setError('');
    const body = {
      project,
      mode,
      effort: effort === DEFAULT_EFFORT ? undefined : effort,
      tier,
      thinking,
      worktree: worktreeIntent ? worktreeIntent : worktree ? true : undefined,
      persistent: persistent || undefined,
      debug,
      autoApprovePlan: mode === 'plan' || undefined,
    };
    try {
      const inst = await apiFetch<Instance>('/api/instances', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      await refreshProjects();
      await refreshInstances();
      if (!gestureOvertaken(gesture)) selectInstance(inst.id, { userGesture: true, gesture });
      const h: PostWorktreeHook | null | undefined = inst.worktree?.postWorktreeCreate;
      if (h && (h.ran || h.skipped || h.error)) setHook(h);
      else closeDialog('spawn');
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  const hookLabel = hook && hookResultLabel(hook);
  const tone = !hook ? null : hookFailed(hook) ? 'warning' : hook.ran ? 'success' : 'neutral';

  return (
    <form
      className="grid gap-5 max-[360px]:grid-cols-[minmax(0,1fr)]"
      onSubmit={(e) => { e.preventDefault(); void spawn(); }}
    >
      <DialogHeader>
        <DialogTitle>New session</DialogTitle>
        <DialogDescription className="flex items-center gap-1.5">
          <span className="shrink-0">in</span>
          <span className="min-w-0 truncate font-medium text-foreground" title={project}>{project}</span>
          {worktreeIntent && <span className="flex min-w-0 items-center gap-1 font-mono text-xs"><GitBranchIcon className="size-3 shrink-0" /><span className="truncate" title={worktreeIntent}>{worktreeIntent}</span></span>}
        </DialogDescription>
      </DialogHeader>

      <div className="grid gap-2">
        <Label>Model</Label>
        <div className="grid grid-cols-2 gap-2 max-[360px]:grid-cols-1 sm:grid-cols-4" role="radiogroup" aria-label="Capability tier">
          {tiers.map((t) => (
            <button
              key={t}
              type="button"
              role="radio"
              aria-checked={t === tier}
              data-tier={t}
              onClick={() => setTier(t)}
              className={cn(
                'flex flex-col items-start gap-0.5 rounded-xl border px-3 py-2 text-left transition-colors',
                t === tier ? 'border-primary bg-primary/8 ring-1 ring-primary/30' : 'hover:border-foreground/20 hover:bg-muted/50',
              )}
            >
              <span className="text-sm font-medium">{getTierLabel(t)}</span>
              <span className="truncate text-xs text-muted-foreground">{tierSublabel(t)}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="grid gap-2">
        <Label>Mode</Label>
        <div className="grid grid-cols-2 gap-2 max-[360px]:grid-cols-1" role="radiogroup" aria-label="Spawn mode">
          {([
            ['plan', 'Plan & approve', 'Proposes a plan you approve first'],
            ['bypassPermissions', 'Code', 'Writes code and runs commands right away'],
          ] as const).map(([m, label, hint]) => (
            <button
              key={m}
              type="button"
              role="radio"
              aria-checked={mode === m}
              data-mode={m}
              onClick={() => setMode(m)}
              className={cn(
                'flex flex-col items-start gap-0.5 rounded-xl border px-3 py-2 text-left transition-colors',
                mode === m ? (m === 'plan' ? 'border-plan bg-plan/8 ring-1 ring-plan/30' : 'border-primary bg-primary/8 ring-1 ring-primary/30') : 'hover:border-foreground/20 hover:bg-muted/50',
              )}
            >
              <span className="text-sm font-medium">{label}</span>
              <span className="text-xs text-muted-foreground">{hint}</span>
            </button>
          ))}
        </div>
      </div>

      <Collapsible open={advanced} onOpenChange={setAdvanced}>
        <CollapsibleTrigger className="group/adv flex items-center gap-1.5 text-sm font-medium text-muted-foreground hover:text-foreground">
          <ChevronRightIcon className="size-4 transition-transform group-data-[state=open]/adv:rotate-90" /> Advanced options
        </CollapsibleTrigger>
        <CollapsibleContent className="mt-3 grid gap-4 rounded-xl border bg-muted/30 p-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label htmlFor="sd-effort">Effort</Label>
              <Select value={effort} onValueChange={setEffort}>
                <SelectTrigger id="sd-effort" className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={DEFAULT_EFFORT}>Default ({getActiveTierEffort(tier)})</SelectItem>
                  {getEffortLevels().map((l) => <SelectItem key={l} value={l}>{l}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="sd-thinking">Thinking</Label>
              <Select value={thinking} onValueChange={setThinking}>
                <SelectTrigger id="sd-thinking" className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="adaptive">Adaptive (Claude decides)</SelectItem>
                  <SelectItem value="enabled">Enabled</SelectItem>
                  <SelectItem value="disabled">Disabled</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <CheckRow id="sd-worktree" checked={worktree} disabled={!!worktreeIntent || !isGit || unborn} onChange={setWorktree} label="Run in an isolated git worktree" hint={worktreeHint} />
          <CheckRow id="sd-persistent" checked={persistent} onChange={setPersistent} label="Persistent session" hint="Stays listed when it ends instead of being archived. The transcript is kept and the session can be resumed either way." />
          <CheckRow id="sd-debug" checked={debug} onChange={(v) => { debugTouched.current = true; setDebug(v); }} label="Debug mode" hint={<>Captures stdin, stdout and stderr to <code className="font-mono">&lt;cwd&gt;/.code-conductor/debug/&lt;instance-id&gt;/</code></>} />
        </CollapsibleContent>
      </Collapsible>

      <FormError>{error}</FormError>

      {hook && tone && (hook.output ? (
        <Collapsible defaultOpen={hookFailed(hook)} className="rounded-xl border" data-hook-tone={tone}>
          <CollapsibleTrigger className={cn('group/hook flex w-full items-center gap-2 px-3 py-2 text-left text-sm', TONE_CLASS[tone])}>
            <TerminalIcon className="size-4" /> Worktree hook: {hookLabel}
            <ChevronRightIcon className="ml-auto size-4 transition-transform group-data-[state=open]/hook:rotate-90" />
          </CollapsibleTrigger>
          <CollapsibleContent>
            <pre className="max-h-60 overflow-auto border-t bg-muted/40 px-3 py-2 font-mono text-xs whitespace-pre-wrap" data-hook-output>{hook.output}</pre>
          </CollapsibleContent>
        </Collapsible>
      ) : (
        <div data-hook-tone={tone} className={cn('flex items-center gap-2 rounded-xl border px-3 py-2 text-sm', TONE_CLASS[tone])}>
          <TerminalIcon className="size-4" /> Worktree hook: {hookLabel}
        </div>
      ))}

      <DialogFooter>
        {hook ? (
          <Button type="button" onClick={() => closeDialog('spawn')}>Done</Button>
        ) : (
          <>
            <Button type="button" variant="ghost" onClick={() => closeDialog('spawn')}>Cancel</Button>
            <Button type="submit" disabled={busy}>
              {busy ? <LoaderCircleIcon className="animate-spin" /> : <SparklesIcon />} Start session
            </Button>
          </>
        )}
      </DialogFooter>
    </form>
  );
}

export function CheckRow({ id, checked, onChange, label, hint, disabled }: {
  id: string; checked: boolean; onChange: (v: boolean) => void; label: React.ReactNode; hint?: React.ReactNode; disabled?: boolean;
}) {
  return (
    <div className="flex items-start gap-3">
      <Checkbox id={id} checked={checked} disabled={disabled} onCheckedChange={(v) => onChange(v === true)} className="mt-0.5" />
      <div className="grid gap-0.5">
        <Label htmlFor={id} className={cn('font-normal', disabled && 'opacity-60')}>{label}</Label>
        {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
      </div>
    </div>
  );
}

export function SpawnDialog() {
  const slot = useStore(dialogStore, (s) => s.spawn);
  const key = useOpenKey(slot);
  return (
    <Dialog open={!!slot} onOpenChange={(o) => { if (!o) closeDialog('spawn'); }}>
      {slot && (
        <DialogContent className="sm:max-w-xl" data-dialog="spawn">
          <SpawnBody key={key} project={slot.project} worktreeIntent={slot.opts.worktree ?? null} />
        </DialogContent>
      )}
    </Dialog>
  );
}
