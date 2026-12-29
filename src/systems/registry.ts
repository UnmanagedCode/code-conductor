// System resolution: the one place a project name becomes a System handle, and
// the one reader of a project record's `location`.
//
// `local` is in-process; every other system is reached by launching the
// provider command its registry row carries (docs/systems-protocol.md). A row
// with no provider command, and an id with no row, are REFUSED BY NAME, never
// resolved local (systemById).

import { readProjectRecord } from '../projectRecord.ts';
import type { ProjectLocation } from '../projectRecord.ts';
import { httpError } from '../httpError.ts';
import { SystemError } from './protocol.ts';
import { LocalSystem, LOCAL_SYSTEM_ID } from './localSystem.ts';
import { hostPlatform } from '../platform/index.ts';
import { ProviderSystem } from './providerSystem.ts';
import type { Handshake } from './providerConnection.ts';
import type { System, SystemLstat } from './system.ts';

export { LOCAL_SYSTEM_ID };

// The hidden `.conduct` project, home of the conductor sessions. The name is
// defined here, not in src/conduct.ts, because the pin in placementOf needs it,
// and importing conduct.ts, which imports src/projects.ts, would close a cycle.
export const CONDUCT_PROJECT_NAME = '.conduct';

// A row in the system registry (Settings → Systems). `managed` marks a
// CODE-authoritative row: it always exists, is never persisted and cannot be
// edited or removed.
export interface SystemRecord {
  id: string;
  label: string;
  managed: boolean;
  // The provider command, as argv — argv[0] is the executable, and it is never
  // run through a shell (quoting would become part of the contract). Absent on
  // the managed `local` row, which is in-process, and on a user row that has
  // not been given one: such a row is a name with nothing behind it.
  launch?: string[];
  // Where cc creates worktree checkouts for projects on this system, as an
  // ABSOLUTE POSIX path; absent means the default in worktreePathFor
  // (src/worktrees.ts). Per SYSTEM, not per project, because a remote target is
  // discovered from the provider and is not registered state.
  worktreesDir?: string;
}

// `local` is the machine cc runs on. It is managed for the same reason the
// `claude` backend row is: it is not a thing the user configured, it is the
// system every project is on until told otherwise, and a store that could
// delete it could strand every project.
export const MANAGED_SYSTEMS: readonly SystemRecord[] = [
  { id: LOCAL_SYSTEM_ID, label: 'This machine', managed: true },
];

export const MANAGED_SYSTEM_IDS: readonly string[] = MANAGED_SYSTEMS.map(s => s.id);

// Test seam: this variable replaces the in-process `local` system with a
// ProviderSystem over the named command, so the test suite runs over the wire
// protocol (`npm run gate:systems`, docs/testing-systems.md).
export const LOCAL_PROVIDER_ENV = 'CC_LOCAL_SYSTEM_PROVIDER';

// GATE-ONLY: the target of that stand-in provider `local` is bound to, so the
// gate covers NAMED targets, which `placementOf` never produces for `local`.
// Inert without LOCAL_PROVIDER_ENV (buildLocalSystem).
export const LOCAL_REMOTE_ENV = 'CC_LOCAL_SYSTEM_REMOTE_ID';

// `varName` is the setting the value came FROM, so a typo is reported against
// the variable the reader actually set — the conformance harness parses
// CC_CONFORMANCE_PROVIDER through here too, and naming the wrong one sends them
// looking in the wrong place.
export function parseProviderLaunch(spec: string, varName: string = LOCAL_PROVIDER_ENV): string[] {
  const trimmed = spec.trim();
  if (trimmed.startsWith('[')) {
    const v: unknown = JSON.parse(trimmed);
    if (!Array.isArray(v) || v.length === 0 || v.some(x => typeof x !== 'string')) {
      throw new Error(`${varName} must be a non-empty JSON array of strings`);
    }
    return v as string[];
  }
  return [trimmed];
}

function buildLocalSystem(): System {
  const spec = process.env[LOCAL_PROVIDER_ENV];
  // THIS RETURN IS THE GUARD, and its position is the whole of it: the real
  // in-process system leaves before LOCAL_REMOTE_ENV is ever looked at.
  if (!spec?.trim()) return new LocalSystem(hostPlatform);  // process-wide, so host-bound
  const remoteId = process.env[LOCAL_REMOTE_ENV]?.trim() || null;
  return new ProviderSystem({ id: LOCAL_SYSTEM_ID, remoteId, launch: { argv: parseProviderLaunch(spec) } });
}

// One instance for the process: a System handle is a connection, not a value,
// and two `local` handles would be two identities for one machine.
const LOCAL: System = buildLocalSystem();

export function localSystem(): System {
  return LOCAL;
}

// Where a project's tree lives. One system can serve many targets, so `path`
// identifies a tree only together with both `system` and `remoteId`.
export interface ProjectPlacement {
  system: string;
  // Which target of that system, or null for the provider's own default.
  remoteId: string | null;
  path: string;
}

// THE PIN, and the one reader of a record's `location`. Takes an already-read
// location, so a caller holding a record does not read it twice.
export function placementOf(projectName: string, location: ProjectLocation): ProjectPlacement {
  // `.conduct` IS the orchestrator and runs on cc's own host: its dir is
  // cc-owned, its sessions drive other projects over MCP on 127.0.0.1, and the
  // store it reads is local by invariant. So a record naming a system for it is
  // IGNORED. Every reader of a project's system comes through here.
  if (projectName === CONDUCT_PROJECT_NAME || location.kind === 'local') {
    // A local system forces `remoteId` null: cc's own machine is one machine,
    // and a record naming a target on it names nothing.
    return { system: LOCAL_SYSTEM_ID, remoteId: null, path: location.path };
  }
  return { system: location.system, remoteId: location.remoteId, path: location.path };
}

// The placement of a REGISTERED project, or null when no record names it.
export async function projectPlacement(projectName: string): Promise<ProjectPlacement | null> {
  const record = await readProjectRecord(projectName);
  return record ? placementOf(projectName, record.location) : null;
}

// The System a project's tree, git repo and shell commands live on. An
// unregistered name resolves to cc's own machine — the caller that needs the
// name to EXIST asks getProject, which 404s.
export async function resolveSystem(projectName: string): Promise<System> {
  const placement = await projectPlacement(projectName);
  if (!placement || placement.system === LOCAL_SYSTEM_ID) return LOCAL;
  return systemById(placement.system, placement.remoteId, `project '${projectName}'`);
}

// One owning handle per system id, since a handle is a CONNECTION (a provider
// process), plus a bound view per remote sharing it. `key` is the launch argv,
// so a changed provider command replaces the whole entry.
const HANDLES = new Map<string, { key: string; sys: ProviderSystem; views: Map<string, ProviderSystem> }>();

function handleFor(row: SystemRecord, argv: string[], remoteId: string | null): ProviderSystem {
  const key = JSON.stringify(argv);
  let cur = HANDLES.get(row.id);
  if (cur && cur.key !== key) {
    // The whole entry goes, views included: a view left behind would keep
    // serving over a connection that is about to be killed.
    disposeSystemHandle(row.id);
    cur = undefined;
  }
  if (!cur) {
    cur = { key, sys: new ProviderSystem({ id: row.id, launch: { argv } }), views: new Map() };
    HANDLES.set(row.id, cur);
  }
  if (remoteId === null) return cur.sys;
  let view = cur.views.get(remoteId);
  if (!view) {
    view = cur.sys.bindRemote(remoteId);
    cur.views.set(remoteId, view);
  }
  return view;
}

// Bumped whenever a live handle is dropped: the machine behind that id may now
// be a different one. Why the plugin catalog needs this: placementFingerprint
// (src/plugins/contributions.ts).
let handleGeneration = 0;

export function systemHandleGeneration(): number {
  return handleGeneration;
}

// Drop a system's live handle, shutting its provider process down. Called when
// a row is removed or its provider command changes, and by tests between
// fixtures.
export function disposeSystemHandle(id: string): void {
  const cur = HANDLES.get(id);
  if (!cur) return;
  handleGeneration++;
  // Views first, so each forgets its own shell before the process they all
  // share goes away. Only the OWNER's dispose kills it.
  for (const view of cur.views.values()) view.dispose();
  cur.sys.dispose();
  HANDLES.delete(id);
}

export function disposeSystemHandles(): void {
  for (const id of [...HANDLES.keys()]) disposeSystemHandle(id);
}

// `subject` names what is being resolved ("project 'x'"), so a refusal answers
// the caller's question. Every refusal is NAMED AND DISTINCT, one per repair:
// falling back to `local` would run the operation on the wrong machine and
// report success.
export async function systemById(id: string, remoteId: string | null, subject: string): Promise<System> {
  if (id === LOCAL_SYSTEM_ID) return LOCAL;
  // Dynamic: src/appSettings.ts imports this module for MANAGED_SYSTEMS, and a
  // static import back would close the cycle at module-evaluation time. Same
  // device projects.ts uses for worktrees.ts.
  const { getSystem } = await import('../appSettings.ts');
  const row = getSystem(id);
  if (!row) {
    throw systemRefusal(501, 'SYSTEM_NOT_REGISTERED',
      `${subject} is registered on system '${id}', which is not in the system registry`);
  }
  const argv = row.launch ?? [];
  if (argv.length === 0) {
    throw systemRefusal(501, 'SYSTEM_NO_PROVIDER',
      `${subject} is registered on system '${id}', which has no provider command — `
      + `give it one in Settings → Systems`);
  }
  const sys = handleFor(row, argv, remoteId);
  // Connect HERE, not at first use: tryResolveProject (src/projectRegistry.ts)
  // turns this refusal into the row's `systemUnreachable` reason, while a lazy
  // handle would fail every fact separately with nothing to say why.
  try { await sys.connect(); }
  catch (e) {
    throw systemRefusal(502, 'SYSTEM_UNREACHABLE',
      `${subject} is on system '${id}', which cannot be reached: ${e instanceof Error ? e.message : String(e)}`);
  }
  // And asking about the REMOTE here, for the same reason: a refusal at
  // resolution is what the degraded listing renders. It runs once per
  // connection generation, so this is not a round trip per resolution.
  if (remoteId !== null) {
    try { await sys.assertRemoteKnown(); }
    catch (e) {
      if (e instanceof SystemError && e.code === 'EUNSUPPORTED') {
        // A CONFIG error, like the two above: the provider cannot do this at
        // all, and the repair is to drop the remote or upgrade the provider.
        throw systemRefusal(501, 'SYSTEM_NO_REMOTES',
          `${subject} names remote '${remoteId}' on system '${id}', but ${e.message} — `
          + `clear the remote, or give the system a provider that serves named targets`);
      }
      if (e instanceof SystemError && e.code === 'ENOREMOTE') {
        // 502 for the same reason SYSTEM_UNREACHABLE is: the far side ANSWERED.
        throw systemRefusal(502, 'REMOTE_NOT_FOUND',
          `${subject} is on remote '${remoteId}' of system '${id}', which does not serve it: ${e.message}`);
      }
      throw e;
    }
  }
  return sys;
}

// A LIVE, NON-MEMOISED round trip to the far side, one per spawn. `connect()`,
// `assertRemoteKnown()` and `mirror()` memoise on the handshake object, which is
// the connection GENERATION, so a target that became unreachable after it began
// is invisible to them until first use. For an ordinary operation that is fine;
// a FUSE-union worker would be mounted onto a system that is not there and see
// only -EIO on every project path. `lstat` is not memoised. The three refusals
// below are three repairs: the far side does not serve the target, it did not
// answer, or it answered something else.
//
// Returns `null` when the root is absent, which is a configuration fault the
// caller names; a thrown refusal is a liveness fault.
export async function probeMirrorRoot(sys: System, subject: string, mirrorRoot: string): Promise<SystemLstat | null> {
  try {
    return await sys.lstat(mirrorRoot);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    const code = e instanceof SystemError ? e.code : undefined;
    // Only for a BOUND handle: an unbound one has no remote to name, and a
    // refusal reading "remote 'null'" points at nothing.
    if (code === 'ENOREMOTE' && sys.remoteId !== null) {
      throw systemRefusal(502, 'REMOTE_NOT_FOUND',
        `${subject} is on remote '${sys.remoteId}' of system '${sys.id}', which does not serve it: ${why}`);
    }
    if (code === 'ETRANSPORT' || code === 'ETIMEDOUT') {
      throw systemRefusal(502, 'SYSTEM_UNREACHABLE',
        `${subject} is on system '${sys.id}', which did not answer a live check: ${why}`);
    }
    throw systemRefusal(502, 'SYSTEM_UNREACHABLE',
      `${subject} is on system '${sys.id}', which could not lstat its mirror root '${mirrorRoot}': ${why}`);
  }
}

// Marked as a family (isSystemRefusal), so a caller whose contract promises a
// value, like mergeWorktreeIntoParent, can turn these into a returned refusal
// without matching on message text.
function systemRefusal(statusCode: number, code: string, message: string): Error {
  return httpError(statusCode, message, { code, systemRefusal: true });
}

export function isSystemRefusal(e: unknown): e is Error & { code: string } {
  return !!e && typeof e === 'object' && (e as { systemRefusal?: unknown }).systemRefusal === true;
}

// The registry's check BEFORE it persists a row, while the user is still looking
// at the command. It uses its own throwaway handle: a row that is not saved
// must leave no live connection behind.
export async function probeSystemLaunch(argv: string[]): Promise<Handshake> {
  const probe = new ProviderSystem({ id: '(probe)', launch: { argv } });
  try { return await probe.connect(); }
  finally { probe.dispose(); }
}
