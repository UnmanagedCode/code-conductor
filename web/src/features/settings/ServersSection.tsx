import * as React from 'react';
import { ArrowDownIcon, ArrowUpIcon, PencilIcon, Trash2Icon } from 'lucide-react';
import { SERVER_LETTERS_MAX, SERVER_NAME_MAX } from '@shared/servers';
import { topicInitials } from '@shared/topics';
import type { ServerRow, ServerState } from '@shared/wireRows';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { ColorSwatches, firstUnusedColor } from '@/components/ColorSwatches';
import { useStore } from '@/state/createStore';
import { useServerPage } from '@/state/embed';
import { confirmDialog } from '@/ui/feedback';
import { cn } from '@/lib/utils';
import { patchServer, postServer, putCcName, putServerOrder, refusalCode, testServer, type ServerLogin, type TestResult } from '@/features/servers/api';
import { removeServer } from '@/features/servers/actions';
import { usePortalName } from '@/features/servers/bar';
import { ServerTile, isAway } from '@/features/servers/ServerTile';
import { refreshServers, serversStore } from '@/features/servers/store';
import { SectionIntro, SettingsCard, Status, Field } from './ui';
import { errText } from './api';
import { closeServerForm, editServerForm, hasAddress, openServerForm, serversDraftStore, type LoginChoice, type ServersDraft } from '@/features/servers/serversDraft';

const STATE_LABELS: Record<Exclude<ServerState, 'self'>, string> = {
  ok: 'Connected', checking: 'Connecting…', unreachable: 'Offline', login_refused: 'Login refused', not_cc: 'Not a cc', outdated: 'Too old, needs an update',
};
const stateLabel = (state: ServerState, own: string): string => (state === 'self' ? `Leads back to ${own}` : STATE_LABELS[state]);

/** A cc's name in running text: it can be one long word. */
const Name = ({ children }: { children: string }) => <span className="[overflow-wrap:anywhere]">{children}</span>;

const REFUSALS: Record<string, string> = {
  SERVER_NAME_INVALID: `Enter a name of at most ${SERVER_NAME_MAX} characters.`,
  SERVER_LETTERS_INVALID: 'Use one or two characters for the icon.',
  SERVER_COLOR_UNKNOWN: 'Pick one of the colours.',
  SERVER_URL_INVALID: 'Enter the full address, starting with http:// or https://, without a user name or a ? or # part.',
  SERVER_LOGIN_INVALID: 'Enter a user name without a colon, and a password without special control characters.',
  SERVER_URL_TAKEN: 'Another server on the list already has this address.',
  SERVER_NOT_FOUND: 'This server is no longer on the list.',
  SERVER_ORDER_MISMATCH: 'The list changed meanwhile. Try again.',
};
const leadsBack = () => `That address leads back to ${serversStore.get().name}.`;
function refusalText(e: unknown): string {
  const code = refusalCode(e);
  return code === 'SERVER_IS_SELF' ? leadsBack() : REFUSALS[code ?? ''] ?? errText(e);
}

function findingText({ state, detail }: TestResult): string {
  const cause = detail ? ` (${detail})` : '';
  switch (state) {
    case 'ok': return 'Connected: a cc answers there.';
    case 'unreachable': return `Nothing answers at that address${cause}. You can still save it, for example when that computer is asleep.`;
    case 'login_refused': return 'That address refused the login. Check the user name and password.';
    case 'not_cc': return `Something answers there, but it is not a cc${cause}.`;
    case 'outdated': return 'A cc answers there, but it is too old to be shown here and needs an update.';
    case 'self': return leadsBack();
  }
}

/** The `login` field of a test or a save: left out to keep what is stored, null to remove it. */
function loginField({ editing, form }: ServersDraft): { login?: ServerLogin | null } {
  const typed = { login: { user: form.user, password: form.password } };
  if (editing?.hasLogin) return form.loginChoice === 'keep' ? {} : form.loginChoice === 'remove' ? { login: null } : typed;
  return form.user || form.password ? typed : {};
}

/** Tests the address, then saves; with `anyway` it saves untested. The form stays open on a finding or a refusal. An answer that comes after its form closed (its server was removed) changes no form. */
async function submit(anyway: boolean): Promise<void> {
  const draft = serversDraftStore.get();
  const { editing, form, busy } = draft;
  if (busy) return;
  const open = () => serversDraftStore.get().form === form;
  // The last finding stays until the next answer: its button may have the focus, and without it the buttons can wrap differently and move the page.
  serversDraftStore.set({ busy: true, status: null });
  try {
    if (!anyway) {
      const finding = await testServer({ ...(editing ? { id: editing.id } : {}), url: form.url, ...loginField(draft) });
      if (!open()) return;
      serversDraftStore.set({ finding: finding.state === 'ok' ? null : finding });
      if (finding.state !== 'ok') return;
    }
    const body = {
      name: form.name, letters: form.letters.trim() || topicInitials(form.name), url: form.url,
      color: form.color ?? firstUnusedColor(serversStore.get().servers.map((s) => s.color)), ...loginField(draft),
    };
    await (editing ? patchServer(editing.id, body) : postServer(body));
    if (open()) closeServerForm();
    await refreshServers();
  } catch (e) {
    if (open()) serversDraftStore.set({ status: refusalText(e) });
    if (refusalCode(e) === 'SERVER_NOT_FOUND') void refreshServers();
  } finally {
    if (open()) serversDraftStore.set({ busy: false });
  }
}

const LOGIN_CHOICES: readonly [LoginChoice, string][] = [['keep', 'Keep the stored login'], ['replace', 'Replace it'], ['remove', 'Remove it']];

function LoginFields() {
  const { editing, form } = useStore(serversDraftStore, (s) => s);
  const stored = !!editing?.hasLogin;
  return (
    <>
      {stored && (
        <RadioGroup aria-label="Login" value={form.loginChoice} onValueChange={(v) => editServerForm({ loginChoice: v as LoginChoice, user: '', password: '' })} className="flex flex-wrap gap-x-5 gap-y-2 @xl:col-span-2">
          {LOGIN_CHOICES.map(([value, label]) => (
            <label key={value} className="flex items-center gap-2 text-sm"><RadioGroupItem value={value} /> {label}</label>
          ))}
        </RadioGroup>
      )}
      {(!stored || form.loginChoice === 'replace') && (
        <>
          <Field label="User (optional)" htmlFor="sv-user">
            <Input id="sv-user" value={form.user} onChange={(e) => editServerForm({ user: e.target.value })} autoComplete="off" autoCapitalize="none" spellCheck={false} />
          </Field>
          <Field label="Password (optional)" htmlFor="sv-password">
            <Input id="sv-password" type="password" value={form.password} onChange={(e) => editServerForm({ password: e.target.value })} autoComplete="new-password" />
          </Field>
        </>
      )}
    </>
  );
}

function ServerFormCard() {
  const { editing, form, finding, status, busy } = useStore(serversDraftStore, (s) => s);
  const servers = useStore(serversStore, (s) => s.servers);
  const suggested = React.useMemo(() => firstUnusedColor(servers.map((s) => s.color)), [servers]);
  const verb = editing ? 'save' : 'add';
  const ref = React.useRef<HTMLFormElement>(null);
  // The form is below the list: an edit brings it into view. The caller remounts it for another server.
  React.useEffect(() => { if (serversDraftStore.get().editing) ref.current?.focus(); }, []);
  const result = busy ? null : status ?? finding;
  const statusRef = React.useRef<HTMLDivElement>(null);
  const buttonsRef = React.useRef<HTMLDivElement>(null);
  // The status first: it is directly below the buttons, so the second call cannot push it out again.
  React.useLayoutEffect(() => {
    if (!result) return;
    statusRef.current?.scrollIntoView?.({ block: 'nearest' });
    buttonsRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [result]);
  return (
    <SettingsCard title={editing ? `Edit ${editing.name}` : 'Add a server'}>
      {/* A gap, not the card's margins: index.css lets every property transition under reduced motion, so the scroll above would measure a margin's old value. */}
      <div className="grid grid-cols-1 gap-4">
        {/* noValidate: the server's refusal says what an address needs; the browser's own check would stop before it. */}
        <form ref={ref} tabIndex={-1} className="scroll-mt-16 outline-none" noValidate aria-label={editing ? 'Edit server' : 'Add server'} onSubmit={(e) => { e.preventDefault(); void submit(false); }}>
          {/* Not `disabled`: that drops the focus. The draft store and `submit` refuse changes while busy. */}
          <fieldset aria-disabled={busy} className={cn('grid min-w-0 gap-3 @xl:grid-cols-2', busy && 'pointer-events-none [&_:is([data-slot=button],[data-slot=input],[data-slot=radio-group-item])]:opacity-50')}>
            <Field label="Name" htmlFor="sv-name">
              <Input id="sv-name" value={form.name} maxLength={SERVER_NAME_MAX} onChange={(e) => editServerForm({ name: e.target.value })} placeholder="e.g. Workstation" autoComplete="off" />
            </Field>
            <Field label="Icon letters" htmlFor="sv-letters">
              <Input id="sv-letters" value={form.letters} maxLength={2 * SERVER_LETTERS_MAX} onChange={(e) => editServerForm({ letters: e.target.value })} placeholder={topicInitials(form.name) || 'Taken from the name'} autoComplete="off" />
            </Field>
            <Field label="Address" htmlFor="sv-url" className="@xl:col-span-2">
              <Input id="sv-url" type="url" inputMode="url" value={form.url} onChange={(e) => editServerForm({ url: e.target.value })} placeholder="e.g. http://workstation:8787" autoComplete="off" autoCapitalize="none" spellCheck={false} />
            </Field>
            <div className="grid gap-1.5 @xl:col-span-2">
              <span id="sv-color-label" className="text-xs font-medium text-muted-foreground">Colour</span>
              <ColorSwatches labelledBy="sv-color-label" value={form.color ?? suggested} onChange={(color) => editServerForm({ color })} />
            </div>
            <LoginFields />
            <div ref={buttonsRef} className="flex flex-wrap justify-end gap-2 @xl:col-span-2">
              {editing && <Button type="button" variant="ghost" onClick={() => { if (!busy) closeServerForm(); }}>Cancel</Button>}
              {finding && <Button type="button" variant="outline" onClick={() => void submit(true)}>{editing ? 'Save anyway' : 'Add anyway'}</Button>}
              <Button type="submit">Test and {verb}</Button>
            </div>
          </fieldset>
        </form>
        <Status ref={statusRef} text={busy ? 'Checking…' : status ?? (finding && findingText(finding))} tone={busy ? 'muted' : 'error'} />
      </div>
    </SettingsCard>
  );
}

/** This cc's own name. What is typed stands over a name that changes meanwhile. */
function OwnNameCard({ name }: { name: string }) {
  const [draft, setDraft] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  async function save() {
    if (draft === null || saving) return;
    setSaving(true);
    setError(null);
    try {
      await putCcName(draft);
      await refreshServers();
      setDraft(null);
    } catch (e) { setError(refusalText(e)); }
    finally { setSaving(false); }
  }

  return (
    <SettingsCard title="Own name" description="Shown on the house icon and in notifications once a server is on the list. Left empty, it goes back to the name it started with.">
      <form className="flex gap-2" aria-label="Own name" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        {/* Read-only while it saves, not `disabled`: that drops the focus. */}
        <Input aria-label="Own name" value={draft ?? name} maxLength={SERVER_NAME_MAX} readOnly={saving} onChange={(e) => { setDraft(e.target.value); setError(null); }} autoComplete="off" />
        <Button type="submit" disabled={draft === null}>Save</Button>
      </form>
      <Status text={error} tone="error" />
    </SettingsCard>
  );
}

function ServerItem({ server, own, first, last, onMove, onRemove }: { server: ServerRow; own: string; first: boolean; last: boolean; onMove: (by: -1 | 1) => void; onRemove: () => void }) {
  const { name, letters, color, url, hasLogin, status: { state } } = server;
  return (
    <li className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border bg-card px-4 py-3 shadow-xs" data-server={server.id}>
      <ServerTile server={{ letters, color, state }} />
      <div className="min-w-0 flex-1 basis-48">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="min-w-0 font-medium [overflow-wrap:anywhere]">{name}</span>
          <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground" data-server-state>
            <span aria-hidden className={cn('size-1.5 shrink-0 rounded-full', state === 'ok' ? 'bg-success' : isAway(state) ? 'bg-destructive' : 'bg-muted-foreground')} />
            <Name>{stateLabel(state, own)}</Name>
          </span>
        </div>
        {url !== null && <div className="font-mono text-xs [overflow-wrap:anywhere] text-muted-foreground">{url}</div>}
        {hasLogin && <div className="text-xs text-muted-foreground">Login stored</div>}
      </div>
      <div className="ml-auto flex flex-wrap gap-1">
        <Button variant="ghost" size="icon-sm" disabled={first} onClick={() => onMove(-1)} aria-label={`Move ${name} up`}><ArrowUpIcon /></Button>
        <Button variant="ghost" size="icon-sm" disabled={last} onClick={() => onMove(1)} aria-label={`Move ${name} down`}><ArrowDownIcon /></Button>
        {hasAddress(server) && <Button variant="ghost" size="sm" onClick={() => openServerForm(server)} aria-label={`Edit ${name}`}><PencilIcon /> Edit</Button>}
        <Button variant="ghost" size="sm" className="text-destructive hover:text-destructive" onClick={onRemove} aria-label={`Remove ${name}`}><Trash2Icon /> Remove</Button>
      </div>
    </li>
  );
}

export function ServersSection() {
  const { name: own, servers, loaded } = useStore(serversStore, (s) => s);
  const portal = usePortalName();
  const editing = useStore(serversDraftStore, (s) => s.editing);
  const framed = useServerPage();
  const [error, setError] = React.useState<string | null>(null);

  async function act(run: () => Promise<unknown>) {
    setError(null);
    try { await run(); }
    catch (e) { setError(refusalText(e)); }
  }

  const move = (i: number, by: -1 | 1) => act(async () => {
    const ids = servers.map((s) => s.id);
    [ids[i], ids[i + by]] = [ids[i + by]!, ids[i]!];
    try { await putServerOrder(ids); } finally { await refreshServers(); }
  });

  async function remove({ id, name }: ServerRow) {
    const ok = await confirmDialog({
      title: `Remove "${name}"?`,
      description: <>It leaves the bar, and its page closes in every open browser. What this browser stored for it here, such as unsent text, is deleted. <Name>{name}</Name> and its sessions keep running.</>,
      confirmLabel: 'Remove',
      destructive: true,
    });
    if (!ok) return;
    await act(async () => {
      await removeServer(id);
      if (serversDraftStore.get().editing?.id === id) closeServerForm();
    });
  }

  return (
    <div className="space-y-6">
      <SectionIntro title="Servers">
        {/* The names come with the list. */}
        {loaded && <>A server is one of your other ccs, opened from <Name>{own}</Name>. Only <Name>{own}</Name> needs to reach it, not your browser. A system is a machine or container where a project's files, git repo and commands live.</>}
        {loaded && framed && <> The bar shows the servers of <Name>{portal}</Name>, not this list. Open <Name>{own}</Name> at its own address to use this list.</>}
      </SectionIntro>
      {loaded && <OwnNameCard name={own} />}
      <Status text={error} tone="error" />
      {!loaded && <Status text="Loading…" />}
      {loaded && servers.length === 0 && <p className="text-sm text-muted-foreground">No other servers yet. The bar on the left appears once you add one.</p>}
      {servers.length > 0 && (
        <ul className="grid gap-3" aria-label="Servers" data-testid="server-list">
          {servers.map((s, i) => (
            <ServerItem key={s.id} server={s} own={own} first={i === 0} last={i === servers.length - 1} onMove={(by) => void move(i, by)} onRemove={() => void remove(s)} />
          ))}
        </ul>
      )}
      <ServerFormCard key={editing?.id ?? ''} />
    </div>
  );
}
