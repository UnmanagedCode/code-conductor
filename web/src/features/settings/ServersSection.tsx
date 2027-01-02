import * as React from 'react';
import { flushSync } from 'react-dom';
import { ArrowDownIcon, ArrowUpIcon, KeyRoundIcon, PencilIcon, RotateCwIcon, Trash2Icon, TriangleAlertIcon } from 'lucide-react';
import { SERVER_LETTERS_MAX, SERVER_NAME_MAX } from '@shared/servers';
import { topicInitials } from '@shared/topics';
import type { ServerRow, ServerState, UplinkRow } from '@shared/wireRows';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { ColorSwatches, firstUnusedColor } from '@/components/ColorSwatches';
import { CopyButton } from '@/components/CopyButton';
import { useStore } from '@/state/createStore';
import { useServerPage } from '@/state/embed';
import { confirmDialog } from '@/ui/feedback';
import { cn } from '@/lib/utils';
import {
  acceptCertificate, deleteUplink, patchServer, postDialInServer, postServer, putCcName, putServerOrder, putUplink, refusalCode, renewServerKey, testServer,
  type ServerLogin, type TestResult,
} from '@/features/servers/api';
import { removeServer } from '@/features/servers/actions';
import { usePortalName } from '@/features/servers/bar';
import { ServerTile, isAway } from '@/features/servers/ServerTile';
import { dropServerKey, serverKeysStore, showServerKey } from '@/features/servers/serverKeys';
import { refreshServers, serversStore } from '@/features/servers/store';
import { closeServerForm, editServerForm, openServerForm, serversDraftStore, type LoginChoice, type LoginForm, type ServerForm } from '@/features/servers/serversDraft';
import { closeUplinkForm, editUplinkForm, openUplinkForm, refreshUplink, showUplink, uplinkDraftStore, uplinkStore, watchUplink } from '@/features/servers/uplink';
import { uplinkPlace, uplinkText } from '@/features/servers/uplinkTexts';
import { SectionIntro, SettingsCard, Status, Field } from './ui';
import { errText } from './api';
import { useKeepFocus } from './useKeepFocus';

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
  UPLINK_KEY_INVALID: 'Enter the whole key, as it was shown when it was made. It starts with cck_.',
  UPLINK_NOT_SET: 'This connection was removed meanwhile.',
};
const leadsBack = () => `That address leads back to ${serversStore.get().name}.`;
function refusalText(e: unknown): string {
  const code = refusalCode(e);
  return code === 'SERVER_IS_SELF' ? leadsBack() : REFUSALS[code ?? ''] ?? errText(e);
}

/** Runs what a button asks for. The first value is why the last one was refused. */
function useAction(): [string | null, (run: () => Promise<unknown>) => Promise<void>] {
  const [error, setError] = React.useState<string | null>(null);
  return [error, async (run) => {
    setError(null);
    try { await run(); }
    catch (e) { setError(refusalText(e)); }
  }];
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

/** The `login` field of a request: left out to keep what is stored, null to remove it. */
function loginField(stored: boolean, { loginChoice, user, password }: LoginForm): { login?: ServerLogin | null } {
  const typed = { login: { user, password } };
  if (stored) return loginChoice === 'keep' ? {} : loginChoice === 'remove' ? { login: null } : typed;
  return user || password ? typed : {};
}

/** Tests the address, then saves; with `anyway`, and for a server that opens the connection itself, it saves untested. The form stays open on a finding or a refusal. An answer that comes after its form closed (its server was removed) changes no form. */
async function submit(anyway: boolean): Promise<void> {
  const { editing, form, busy } = serversDraftStore.get();
  if (busy) return;
  const open = () => serversDraftStore.get().form === form;
  const address = { url: form.url, ...loginField(!!editing?.hasLogin, form) };
  // The last finding stays until the next answer: its button may have the focus, and without it the buttons can wrap differently and move the page.
  serversDraftStore.set({ busy: true, status: null });
  try {
    if (form.opener === 'own' && !anyway) {
      const finding = await testServer({ ...(editing ? { id: editing.id } : {}), ...address });
      if (!open()) return;
      serversDraftStore.set({ finding: finding.state === 'ok' ? null : finding });
      if (finding.state !== 'ok') return;
    }
    const look = {
      name: form.name, letters: form.letters.trim() || topicInitials(form.name),
      color: form.color ?? firstUnusedColor(serversStore.get().servers.map((s) => s.color)),
    };
    if (form.opener === 'own') await (editing ? patchServer(editing.id, { ...look, ...address }) : postServer({ ...look, ...address }));
    else if (editing) await patchServer(editing.id, look);
    else {
      const { server, key } = await postDialInServer(look);
      showServerKey(server.id, key);
    }
    await refreshServers();
    if (open()) closeServerForm();
  } catch (e) {
    if (open()) serversDraftStore.set({ status: refusalText(e) });
    if (refusalCode(e) === 'SERVER_NOT_FOUND') void refreshServers();
  } finally {
    if (open()) serversDraftStore.set({ busy: false });
  }
}

const LOGIN_CHOICES: readonly [LoginChoice, string][] = [['keep', 'Keep the stored login'], ['replace', 'Replace it'], ['remove', 'Remove it']];

function LoginFields({ stored, form, onEdit, idPrefix, hint }: { stored: boolean; form: LoginForm; onEdit: (patch: Partial<LoginForm>) => void; idPrefix: string; hint?: string }) {
  return (
    <>
      {stored && (
        <RadioGroup aria-label="Login" value={form.loginChoice} onValueChange={(v) => onEdit({ loginChoice: v as LoginChoice, user: '', password: '' })} className="flex flex-wrap gap-x-5 gap-y-2 @xl:col-span-2">
          {LOGIN_CHOICES.map(([value, label]) => (
            <label key={value} className="flex items-center gap-2 text-sm"><RadioGroupItem value={value} /> {label}</label>
          ))}
        </RadioGroup>
      )}
      {(!stored || form.loginChoice === 'replace') && (
        <>
          <Field label="User (optional)" htmlFor={`${idPrefix}-user`}>
            <Input id={`${idPrefix}-user`} value={form.user} onChange={(e) => onEdit({ user: e.target.value })} autoComplete="off" autoCapitalize="none" spellCheck={false} />
          </Field>
          <Field label="Password (optional)" htmlFor={`${idPrefix}-password`}>
            <Input id={`${idPrefix}-password`} type="password" value={form.password} onChange={(e) => onEdit({ password: e.target.value })} autoComplete="new-password" />
          </Field>
          {hint && <p className="text-xs leading-relaxed text-muted-foreground @xl:col-span-2">{hint}</p>}
        </>
      )}
    </>
  );
}

/** A form whose draft is in a store: dimmed and without effect while `busy`, with its result below its buttons. */
function DraftForm({ ref, label, busy, busyText, result, buttons, onSubmit, children }: {
  ref?: React.Ref<HTMLFormElement>; label: string; busy: boolean; busyText: string; result: string | null; buttons: React.ReactNode; onSubmit: () => void; children: React.ReactNode;
}) {
  const shown = busy ? null : result;
  const statusRef = React.useRef<HTMLDivElement>(null);
  const buttonsRef = React.useRef<HTMLDivElement>(null);
  // The status first: it is directly below the buttons, so the second call cannot push it out again.
  React.useLayoutEffect(() => {
    if (!shown) return;
    statusRef.current?.scrollIntoView?.({ block: 'nearest' });
    buttonsRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [shown]);
  return (
    // A gap, not the card's margins: index.css lets every property transition under reduced motion, so the scroll above would measure a margin's old value.
    <div className="grid grid-cols-1 gap-4">
      {/* noValidate: the server's refusal says what an address needs; the browser's own check would stop before it. */}
      <form ref={ref} tabIndex={-1} className="scroll-mt-16 outline-none" noValidate aria-label={label} onSubmit={(e) => { e.preventDefault(); onSubmit(); }}>
        {/* Not `disabled`: that drops the focus. The draft store and the submit refuse changes while busy. */}
        <fieldset aria-disabled={busy} className={cn('grid min-w-0 gap-3 @xl:grid-cols-2', busy && 'pointer-events-none [&_:is([data-slot=button],[data-slot=input],[data-slot=radio-group-item])]:opacity-50')}>
          {children}
          <div ref={buttonsRef} className="flex flex-wrap justify-end gap-2 @xl:col-span-2">{buttons}</div>
        </fieldset>
      </form>
      <Status ref={statusRef} text={busy ? busyText : result} tone={busy ? 'muted' : 'error'} />
    </div>
  );
}

function OpenerField({ own, form }: { own: string; form: ServerForm }) {
  const answers: [ServerForm['opener'], string, React.ReactNode][] = [
    ['own', own, 'It can open the address of the new server.'],
    ['server', form.name.trim() || 'The new server', <>For a computer that <Name>{own}</Name> cannot reach, such as one behind a home router. You get a key to enter there.</>],
  ];
  return (
    <div className="grid min-w-0 gap-1.5 @xl:col-span-2">
      <span id="sv-opener-label" className="text-xs font-medium text-muted-foreground">Who opens the connection?</span>
      <RadioGroup aria-labelledby="sv-opener-label" value={form.opener} onValueChange={(v) => editServerForm({ opener: v as ServerForm['opener'] })} className="grid-cols-1 gap-2">
        {answers.map(([value, name, text]) => (
          <div key={value} className="grid grid-cols-1 gap-0.5">
            <label className="flex items-center gap-2 text-sm"><RadioGroupItem value={value} aria-describedby={`sv-opener-${value}`} /> <Name>{name}</Name></label>
            {/* Outside the label, which is the radio's name. */}
            <p id={`sv-opener-${value}`} className="pl-6 text-xs leading-relaxed text-muted-foreground">{text}</p>
          </div>
        ))}
      </RadioGroup>
    </div>
  );
}

function ServerFormCard({ own }: { own: string }) {
  const { editing, form, finding, status, busy } = useStore(serversDraftStore, (s) => s);
  const servers = useStore(serversStore, (s) => s.servers);
  const suggested = React.useMemo(() => firstUnusedColor(servers.map((s) => s.color)), [servers]);
  const opensItself = form.opener === 'server';
  const ref = React.useRef<HTMLFormElement>(null);
  // The form is below the list: an edit brings it into view. The caller remounts it for another server.
  React.useEffect(() => { if (serversDraftStore.get().editing) ref.current?.focus(); }, []);
  const save = opensItself ? (editing ? 'Save' : 'Add and get a key') : (editing ? 'Test and save' : 'Test and add');
  return (
    <SettingsCard title={editing ? <>Edit <Name>{editing.name}</Name></> : 'Add a server'}>
      <DraftForm
        ref={ref} label={editing ? 'Edit server' : 'Add server'} busy={busy} busyText={opensItself ? 'Saving…' : 'Checking…'}
        result={status ?? (finding && findingText(finding))} onSubmit={() => void submit(false)}
        buttons={<>
          {editing && <Button type="button" variant="ghost" onClick={() => { if (!busy) closeServerForm(); }}>Cancel</Button>}
          {finding && <Button type="button" variant="outline" onClick={() => void submit(true)}>{editing ? 'Save anyway' : 'Add anyway'}</Button>}
          <Button type="submit">{save}</Button>
        </>}
      >
        <Field label="Name" htmlFor="sv-name">
          <Input id="sv-name" value={form.name} maxLength={SERVER_NAME_MAX} onChange={(e) => editServerForm({ name: e.target.value })} placeholder="e.g. Workstation" autoComplete="off" />
        </Field>
        <Field label="Icon letters" htmlFor="sv-letters">
          <Input id="sv-letters" value={form.letters} maxLength={2 * SERVER_LETTERS_MAX} onChange={(e) => editServerForm({ letters: e.target.value })} placeholder={topicInitials(form.name) || 'Taken from the name'} autoComplete="off" />
        </Field>
        {/* The own name comes with the list. */}
        {!editing && own && <OpenerField own={own} form={form} />}
        {editing && opensItself && (
          <p className="text-sm text-muted-foreground @xl:col-span-2"><Name>{editing.name}</Name> opens the connection to <Name>{own}</Name>. To change that, remove <Name>{editing.name}</Name> and add it again.</p>
        )}
        {!opensItself && (
          <Field label="Address" htmlFor="sv-url" className="@xl:col-span-2">
            <Input id="sv-url" type="url" inputMode="url" value={form.url} onChange={(e) => editServerForm({ url: e.target.value })} placeholder="e.g. http://workstation:8787" autoComplete="off" autoCapitalize="none" spellCheck={false} />
          </Field>
        )}
        <div className="grid gap-1.5 @xl:col-span-2">
          <span id="sv-color-label" className="text-xs font-medium text-muted-foreground">Colour</span>
          <ColorSwatches labelledBy="sv-color-label" value={form.color ?? suggested} onChange={(color) => editServerForm({ color })} />
        </div>
        {!opensItself && <LoginFields stored={!!editing?.hasLogin} form={form} onEdit={editServerForm} idPrefix="sv" />}
      </DraftForm>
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

type Dot = 'up' | 'away' | 'pending';

/** A cc's name with its state beside it. */
function NameAndState({ name, dot, label }: { name: string; dot: Dot; label: string }) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-2">
      <span className="min-w-0 font-medium [overflow-wrap:anywhere]">{name}</span>
      <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground" data-server-state>
        <span aria-hidden className={cn('size-1.5 shrink-0 rounded-full', dot === 'up' ? 'bg-success' : dot === 'away' ? 'bg-destructive' : 'bg-muted-foreground')} />
        <Name>{label}</Name>
      </span>
    </div>
  );
}

/** A server's new key and what to do with it, until the user is done. */
function KeyPanel({ id, name, own, value }: { id: string; name: string; own: string; value: string }) {
  const ref = React.useRef<HTMLDivElement>(null);
  // The form that asked for the key can be far below this row.
  React.useEffect(() => { ref.current?.focus(); }, [value]);
  return (
    <div ref={ref} tabIndex={-1} role="group" aria-labelledby={`sv-key-${id}`} className="grid w-full scroll-my-16 grid-cols-1 gap-3 rounded-lg border bg-muted/40 p-3 text-sm [overflow-wrap:anywhere] outline-none">
      <div id={`sv-key-${id}`} className="font-medium">Connect {name}</div>
      <ol className="grid list-decimal grid-cols-1 gap-2 pl-5">
        <li>
          Copy this key:
          <div className="mt-1.5 flex gap-1">
            <Input readOnly value={value} aria-label={`Key for ${name}`} className="bg-background font-mono" onFocus={(e) => e.currentTarget.select()} />
            <CopyButton getText={() => value} label="Copy key" className="size-9" />
          </div>
        </li>
        <li>On {name}, open its own cc, go to Settings → Servers and press &quot;Set up&quot; at &quot;Show … in&quot;, or &quot;Edit&quot; if it is already set up.</li>
        <li>Enter the address that opens {own} in a browser on {name}, if it is not there yet. Paste the key and press &quot;Connect&quot; or &quot;Save and connect&quot;.</li>
      </ol>
      <p className="text-xs leading-relaxed text-muted-foreground">The key is shown only now. If you close this without copying it, press &quot;New key&quot; to make another one.</p>
      <div className="flex justify-end"><Button variant="outline" size="sm" onClick={() => dropServerKey(id)}>Done</Button></div>
    </div>
  );
}

function ServerItem({ server, own, first, last, onMove, onNewKey, onRemove }: { server: ServerRow; own: string; first: boolean; last: boolean; onMove: (by: -1 | 1) => void; onNewKey: () => void; onRemove: () => void }) {
  const { id, name, letters, color, url, hasLogin, status: { state } } = server;
  const shownKey = useStore(serverKeysStore, (s) => s.keys[id]);
  const newKeyRef = React.useRef<HTMLButtonElement>(null);
  const keep = useKeepFocus(() => true, () => newKeyRef.current);
  return (
    <li className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border bg-card px-4 py-3 shadow-xs" data-server={id} {...keep}>
      <ServerTile server={{ letters, color, state }} />
      <div className="min-w-0 flex-1 basis-48">
        <NameAndState name={name} dot={state === 'ok' ? 'up' : isAway(state) ? 'away' : 'pending'} label={stateLabel(state, own)} />
        {url === null
          ? <div className="text-xs text-muted-foreground">Opens the connection itself</div>
          : <div className="font-mono text-xs [overflow-wrap:anywhere] text-muted-foreground">{url}</div>}
        {hasLogin && <div className="text-xs text-muted-foreground">Login stored</div>}
      </div>
      <div className="ml-auto flex flex-wrap gap-1">
        <Button variant="ghost" size="icon-sm" disabled={first} onClick={() => onMove(-1)} aria-label={`Move ${name} up`}><ArrowUpIcon /></Button>
        <Button variant="ghost" size="icon-sm" disabled={last} onClick={() => onMove(1)} aria-label={`Move ${name} down`}><ArrowDownIcon /></Button>
        <Button variant="ghost" size="sm" onClick={() => openServerForm(server)} aria-label={`Edit ${name}`} data-edit-server><PencilIcon /> Edit</Button>
        {url === null && <Button ref={newKeyRef} variant="ghost" size="sm" onClick={onNewKey} aria-label={`New key for ${name}`}><KeyRoundIcon /> New key</Button>}
        <Button variant="ghost" size="sm" className="text-destructive hover:text-destructive" onClick={onRemove} aria-label={`Remove ${name}`}><Trash2Icon /> Remove</Button>
      </div>
      {shownKey && <KeyPanel id={id} name={name} own={own} value={shownKey} />}
    </li>
  );
}

/** Saves the connection this cc opens, which dials it at once; how that went shows in the status. An answer that comes after the form closed changes no form. */
async function submitUplink(): Promise<void> {
  const { form, busy } = uplinkDraftStore.get();
  if (busy) return;
  const open = () => uplinkDraftStore.get().form === form;
  const key = form.key.trim();
  uplinkDraftStore.set({ busy: true, status: null });
  try {
    showUplink(await putUplink({ url: form.url, ...(key ? { key } : {}), ...loginField(!!uplinkStore.get().row?.hasLogin, form) }));
    if (open()) closeUplinkForm();
  } catch (e) {
    if (open()) uplinkDraftStore.set({ status: refusalText(e) });
  } finally {
    if (open()) uplinkDraftStore.set({ busy: false });
  }
}

function UplinkFormView({ ref, own, row, onSubmit }: { ref: React.Ref<HTMLFormElement>; own: string; row: UplinkRow | null; onSubmit: () => void }) {
  const { form, status, busy } = useStore(uplinkDraftStore, (s) => s);
  return (
    <DraftForm
      ref={ref} label={`Show ${own} in`} busy={busy} busyText="Saving…" result={status} onSubmit={onSubmit}
      buttons={<>
        <Button type="button" variant="ghost" onClick={() => { if (!busy) closeUplinkForm(); }}>Cancel</Button>
        <Button type="submit">{row ? 'Save and connect' : 'Connect'}</Button>
      </>}
    >
      <Field
        label="Address" htmlFor="up-url" className="@xl:col-span-2"
        hint={<>
          The address that opens that cc in a browser on <Name>{own}</Name>.
          {/^\s*http:\/\//i.test(form.url) && ' http:// is not encrypted: others on the way can read the key and the login. That is fine on your own network and over Tailscale. Over the internet, use an https:// address.'}
        </>}
      >
        <Input id="up-url" type="url" inputMode="url" value={form.url} onChange={(e) => editUplinkForm({ url: e.target.value })} placeholder="e.g. http://workstation:8787" autoComplete="off" autoCapitalize="none" spellCheck={false} />
      </Field>
      <Field
        label="Key" htmlFor="up-key" className="@xl:col-span-2"
        hint={row ? 'A key is stored. Leave this empty to keep it.' : <>You get it at that address: in Settings → Servers, add <Name>{own}</Name> as a server and choose it at &quot;Who opens the connection?&quot;.</>}
      >
        <Input id="up-key" value={form.key} onChange={(e) => editUplinkForm({ key: e.target.value })} placeholder="cck_…" className="font-mono" autoComplete="off" autoCapitalize="none" spellCheck={false} />
      </Field>
      <LoginFields stored={!!row?.hasLogin} form={form} onEdit={editUplinkForm} idPrefix="up" hint="Only if that address asks for a login, as a public share can." />
    </DraftForm>
  );
}

const Fingerprint = ({ label, value }: { label: string; value: string }) => (
  <div>
    <dt className="text-xs text-muted-foreground">{label}</dt>
    <dd className="font-mono text-xs [overflow-wrap:anywhere]">{value}</dd>
  </div>
);

function UplinkStatusView({ editRef, own, row, act, onEdit }: { editRef: React.Ref<HTMLButtonElement>; own: string; row: UplinkRow; act: (run: () => Promise<unknown>) => Promise<void>; onEdit: () => void }) {
  const { url, hasLogin, certificate, status: { state, fingerprint } } = row;
  const place = uplinkPlace(row);
  const { label, text, accept, retries } = uplinkText(own, row);
  const write = (run: () => Promise<unknown>) => void act(async () => { try { await run(); } finally { await refreshUplink(); } });

  async function remove() {
    const ok = await confirmDialog({
      title: `Stop showing ${own} in "${place}"?`,
      description: <>The connection is cut, and its key and login are deleted on <Name>{own}</Name>. <Name>{own}</Name> and its sessions keep running. It stays on the list of <Name>{place}</Name> as offline until you remove it there.</>,
      confirmLabel: 'Remove',
      destructive: true,
    });
    if (ok) write(async () => { await deleteUplink(); closeUplinkForm(); });
  }

  return (
    <div className="grid grid-cols-1 gap-3">
      <div>
        <NameAndState name={place} dot={state === 'connected' ? 'up' : state === 'connecting' ? 'pending' : 'away'} label={label} />
        <div className="font-mono text-xs [overflow-wrap:anywhere] text-muted-foreground">{url}</div>
        {hasLogin && <div className="text-xs text-muted-foreground">Login stored</div>}
      </div>
      <Status text={text} />
      {accept && fingerprint && (
        <dl className="grid grid-cols-1 gap-2">
          {certificate === null ? <Fingerprint label="SHA-256 fingerprint" value={fingerprint} /> : <><Fingerprint label="Accepted before" value={certificate} /><Fingerprint label="Now" value={fingerprint} /></>}
        </dl>
      )}
      {retries && <p className="text-sm text-muted-foreground"><Name>{retries}</Name></p>}
      <div className="flex flex-wrap gap-2 @xl:justify-end">
        {/* Its label wraps: beside a wide sidebar it is longer than the card is wide. */}
        {accept && fingerprint && <Button variant="outline" size="sm" className="h-auto min-h-8 shrink whitespace-normal" onClick={() => write(() => acceptCertificate(fingerprint).then(showUplink))}>{accept}</Button>}
        {/* Also while it connects, so it keeps the focus after a press. */}
        {state !== 'connected' && <Button variant="outline" size="sm" onClick={() => write(() => putUplink({}).then(showUplink))}><RotateCwIcon /> Try again</Button>}
        <Button ref={editRef} variant="ghost" size="sm" onClick={onEdit}><PencilIcon /> Edit</Button>
        <Button variant="ghost" size="sm" className="text-destructive hover:text-destructive" onClick={() => void remove()}><Trash2Icon /> Remove</Button>
      </div>
    </div>
  );
}

/** The cc this one opens a connection to, so that one can show it. */
function UplinkCard({ own }: { own: string }) {
  const { row, loaded } = useStore(uplinkStore, (s) => s);
  const open = useStore(uplinkDraftStore, (s) => s.open);
  const [error, act] = useAction();
  const formRef = React.useRef<HTMLFormElement>(null);
  /** "Set up" or "Edit", whichever is there. */
  const openerRef = React.useRef<HTMLButtonElement>(null);
  const keep = useKeepFocus(() => true, () => openerRef.current);
  React.useEffect(watchUplink, []);
  if (!loaded) return null;

  function edit() {
    flushSync(() => openUplinkForm(row));
    formRef.current?.focus();
  }

  return (
    <SettingsCard
      title={<>Show <Name>{own}</Name> in</>}
      description={<>Shows <Name>{own}</Name> in the bar of a cc that cannot reach it. <Name>{own}</Name> opens the connection and keeps it open.</>}
    >
      <div className="grid grid-cols-1 gap-4" {...keep}>
        <Alert variant="warning" role="note">
          <TriangleAlertIcon />
          <AlertDescription className="block">Everyone who can open that address gets full control of <Name>{own}</Name>.</AlertDescription>
        </Alert>
        {row && <UplinkStatusView editRef={openerRef} own={own} row={row} act={act} onEdit={edit} />}
        {!row && !open && <div><Button ref={openerRef} variant="outline" onClick={edit}>Set up</Button></div>}
        <Status text={error} tone="error" />
        {open && <UplinkFormView ref={formRef} own={own} row={row} onSubmit={() => void act(submitUplink)} />}
      </div>
    </SettingsCard>
  );
}

export function ServersSection() {
  const { name: own, servers, loaded } = useStore(serversStore, (s) => s);
  const portal = usePortalName();
  const editing = useStore(serversDraftStore, (s) => s.editing);
  const framed = useServerPage();
  const [error, act] = useAction();
  const listRef = React.useRef<HTMLUListElement>(null);
  // Here, not in the form: that one is remounted when an edit ends.
  const keep = useKeepFocus(() => editing?.id ?? null, (id) => listRef.current?.querySelector<HTMLElement>(`[data-server="${id}"] [data-edit-server]`));

  const move = (i: number, by: -1 | 1) => act(async () => {
    const ids = servers.map((s) => s.id);
    [ids[i], ids[i + by]] = [ids[i + by]!, ids[i]!];
    try { await putServerOrder(ids); } finally { await refreshServers(); }
  });

  async function newKey({ id, name }: ServerRow) {
    const ok = await confirmDialog({
      title: `Make a new key for "${name}"?`,
      description: <>The present key stops working and the connection to <Name>{name}</Name> is cut at once. <Name>{name}</Name> is offline here until you enter the new key there.</>,
      confirmLabel: 'Make a new key',
      destructive: true,
    });
    if (!ok) return;
    await act(async () => {
      try { showServerKey(id, (await renewServerKey(id)).key); } finally { await refreshServers(); }
    });
  }

  async function remove({ id, name, url }: ServerRow) {
    const ok = await confirmDialog({
      title: `Remove "${name}"?`,
      description: <>It leaves the bar, and its page closes in every open browser. What this browser stored for it here, such as unsent text, is deleted. <Name>{name}</Name> and its sessions keep running.{url === null && <> The connection is cut and its key stops working. <Name>{name}</Name> keeps trying to connect until you also remove the connection there, in Settings → Servers.</>}</>,
      confirmLabel: 'Remove',
      destructive: true,
    });
    if (!ok) return;
    await act(async () => {
      await removeServer(id);
      dropServerKey(id);
      if (serversDraftStore.get().editing?.id === id) closeServerForm();
    });
  }

  return (
    <div className="space-y-6">
      <SectionIntro title="Servers">
        {/* The names come with the list. */}
        {loaded && <>A server is one of your other ccs, opened from <Name>{own}</Name>. Your browser does not need to reach it: <Name>{own}</Name> does, or the server connects to <Name>{own}</Name> itself. A system is a machine or container where a project's files, git repo and commands live.</>}
        {loaded && framed && <> The bar shows the servers of <Name>{portal}</Name>, not this list. Open <Name>{own}</Name> at its own address to use this list.</>}
      </SectionIntro>
      {loaded && <OwnNameCard name={own} />}
      <Status text={error} tone="error" />
      {!loaded && <Status text="Loading…" />}
      {loaded && servers.length === 0 && <p className="text-sm text-muted-foreground">No other servers yet. The bar on the left appears once you add one.</p>}
      {servers.length > 0 && (
        <ul ref={listRef} className="grid gap-3" aria-label="Servers" data-testid="server-list">
          {servers.map((s, i) => (
            <ServerItem key={s.id} server={s} own={own} first={i === 0} last={i === servers.length - 1} onMove={(by) => void move(i, by)} onNewKey={() => void newKey(s)} onRemove={() => void remove(s)} />
          ))}
        </ul>
      )}
      <div {...keep}><ServerFormCard key={editing?.id ?? ''} own={own} /></div>
      {loaded && <UplinkCard own={own} />}
    </div>
  );
}
