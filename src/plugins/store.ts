import { promises as fs } from 'node:fs';
import path from 'node:path';
import { orchStoreRoot, writeFileAtomic } from '../projects.ts';
import { isSlug } from '../identifiers.ts';
import { validateToolsReport, type ManifestSource, type PluginMcpTool } from './manifest.ts';
import { errCode, errMsg, isRecord } from '../../shared/basics.ts';

// The plugin host's persistence collaborator: the JSON files under
// `<orchStoreRoot()>/plugins/`, the corrupt-file preservation policy, the load
// notices that policy produces, and the adopt pass that prunes stale runtime
// records. docs/components/plugin-host.md → store.ts gives each file's shape.
//
// exits.json is independent of runtime.json, so the next start overwriting a
// runtime record loses no exit. tools.json is its own file, not a registry.json
// field: a report is not a registry change, and an absent file is the
// fresh-install state. data/<id>/ is plugin-owned (`pluginDataDir`), never read
// or written by the store; it sits under its own `data/` subdir because a plugin
// id may equal a host entry name such as `library`.
//
// Reads hand out SHALLOW COPIES and every mutator writes, so no code outside
// this module can change persisted state without going through a method that
// persists it. `PersistedPluginRecord`'s only non-primitive is `activeVersion`,
// which is always replaced wholesale, so a shallow copy is sufficient.
//
// The file paths are FUNCTIONS, recomputed per call: `orchStoreRoot()` follows
// `PROJECTS_ROOT`, which swaps between test roots (the host's init memo is
// keyed on the same thing).
//
// Every id-keyed map is null-prototype and read through `own()`: a key read
// from a file, or an id naming an Object member (`constructor`, `__proto__`),
// never reaches or resolves to an inherited member.

export interface PersistedPluginRecord {
  project: string;
  enabled: boolean;
  activeVersion?: ManifestSource;
  // Start the backend at boot when it is not already running.
  autoStart: boolean;
}

export interface RuntimeRecord {
  pid: number;
  pgid: number;
  port: number;
  startedAt: string;
  gitHead: string | null;
}

// How the backend's last run ended, as far as cc could tell:
//  - 'exit'    cc's own child, from its 'exit' event: code/signal/time are exact.
//  - 'gone'    a backend cc did not spawn (adopted) found dead on a passive touch.
//              Its exit code and signal are unknowable; the death happened in
//              (lastAliveAt ?? startedAt, at], and `at` is when cc next looked.
//  - 'stopped' cc stopped an adopted backend (no exit event will follow).
export interface ExitRecord {
  pid: number;
  startedAt: string;
  at: string;
  how: 'exit' | 'gone' | 'stopped';
  code: number | null;
  signal: string | null;
  // cc asked it to stop (Stop, Restart, Disable, a version switch).
  stopRequested: boolean;
  // 'gone' only: the last passive touch that saw the pid alive; null = unknown (boot).
  lastAliveAt: string | null;
}

export const EXIT_HISTORY = 10;

export type SetupHook = 'postClone' | 'postPull';

// The last run of an installed plugin's postClone/postPull command. `result`
// null: started and not finished.
export interface SetupRecord {
  entryId: string;
  hook: SetupHook;
  command: string;
  startedAt: string;
  result: { at: string; code: number; tail: string } | null;
}

// A plugin row's view of a SetupRecord; `state` is derived, never stored.
export interface PluginSetup {
  entryId: string;
  hook: SetupHook;
  command: string;
  state: 'running' | 'interrupted' | 'failed' | 'ok';
  startedAt: string;
  finishedAt: string | null;
  code: number | null;
  // null when 'ok': the row list need not carry a passing run's output.
  tail: string | null;
}

function isSetupRecord(v: unknown): boolean {
  if (!isRecord(v)) return false;
  const r = v.result;
  return typeof v.entryId === 'string' && (v.hook === 'postClone' || v.hook === 'postPull')
    && typeof v.command === 'string' && typeof v.startedAt === 'string'
    && (r === null || (isRecord(r) && typeof r.at === 'string' && typeof r.code === 'number' && typeof r.tail === 'string'));
}

const copySetup = (r: SetupRecord): SetupRecord => ({ ...r, result: r.result ? { ...r.result } : null });

export interface PluginStoreDeps {
  // Fired by every registry.json write, BEFORE the write — a failed write still
  // leaves the signal sent. Signalling from the one save path rather than at
  // each mutator's call site is what makes the set provably complete.
  onRegistryChange: () => void;
  // Test seam: runs inside commitReportedTools after tools.json is written and
  // before the commit re-checks ownership.
  _afterToolsWrite?: (id: string) => void | Promise<void>;
  // Test seam: the tools.json writer (default writeFileAtomic).
  _writeToolsFile?: (file: string, text: string) => Promise<void>;
}

type ReportedTools = Record<string, { tools: PluginMcpTool[]; reportedAt: string }>;

// A null-prototype copy of `src`'s own entries.
function dict<T>(src: object = {}): Record<string, T> {
  return Object.assign(Object.create(null) as Record<string, T>, src);
}

function own<T>(map: Record<string, T>, id: string): T | undefined {
  return Object.hasOwn(map, id) ? map[id] : undefined;
}

// A plugin's data dir. Recomputed per call (follows `PROJECTS_ROOT`) and absolute
// even for a relative root. The id is slug-guarded here so traversal-safety does
// not rest on callers. The host never creates or touches the dir.
export function pluginDataDir(id: string): string {
  if (!isSlug(id)) throw new Error(`pluginDataDir: '${id}' is not a valid plugin id`);
  return path.resolve(orchStoreRoot(), 'plugins', 'data', id);
}

export function createPluginStore({ onRegistryChange, _afterToolsWrite, _writeToolsFile = writeFileAtomic }: PluginStoreDeps) {
  let persisted: { plugins: Record<string, PersistedPluginRecord> } = { plugins: dict() };
  let runtimeRecords: Record<string, RuntimeRecord> = dict();
  let exitRecords: Record<string, ExitRecord[]> = dict();
  // exits.json saves chain: concurrent writeFileAtomic renames could land out of
  // order, and the file must end up carrying the newest state.
  let exitsSaving: Promise<void> = Promise.resolve();
  // Keyed only by valid plugin ids, besides being null-prototype.
  let reported: ReportedTools = dict();
  // Keyed by PROJECT name, the checkout setup ran in: two plugin ids can
  // share a project and two projects can share an id.
  let setups: Record<string, SetupRecord> = dict();
  // Projects whose unfinished run THIS process started. Empty after a restart,
  // so an unfinished record then reads 'interrupted'.
  const runningSetups = new Set<string>();
  // setup.json saves chain, for the same reason as exits.json's saves.
  let setupSaving: Promise<void> = Promise.resolve();
  // tools.json commits chain, for the same reason as exits.json's saves.
  let toolsSaving: Promise<void> = Promise.resolve();

  // Non-ENOENT load failures from THIS load pass — surfaced on GET /api/plugins so
  // a user whose plugins came back disabled learns why, and where the old file went.
  let loadNotices: Array<{ file: string; reason: string; backup: string | null }> = [];
  // The notice a failed rollback raised, while tools.json still disagrees with
  // memory; dropped by the next write of the committed state that lands.
  let staleToolsNotice: { file: string; reason: string; backup: string | null } | null = null;

  const registryFile = (): string => path.join(orchStoreRoot(), 'plugins', 'registry.json');
  const runtimeFile = (): string => path.join(orchStoreRoot(), 'plugins', 'runtime.json');
  const exitsFile = (): string => path.join(orchStoreRoot(), 'plugins', 'exits.json');
  const toolsFile = (): string => path.join(orchStoreRoot(), 'plugins', 'tools.json');
  const setupFile = (): string => path.join(orchStoreRoot(), 'plugins', 'setup.json');

  // Backs every file the store reads, deliberately: carving out a
  // registry-only variant would need an extra parameter for no benefit, and each
  // notice names its own file.
  async function loadJson(file: string, fallback: unknown): Promise<unknown> {
    try { return JSON.parse(await fs.readFile(file, 'utf8')); }
    catch (e) {
      if (errCode(e) === 'ENOENT') return fallback;
      // The fallback below silently forgets every plugin's enabled state and pinned
      // version, and this file is the only copy of it — so move the bad file aside
      // rather than letting the next save overwrite it, and record a notice the
      // Settings page shows. A log line alone leaves the user guessing why their
      // plugins came back disabled. A previous `.corrupt` IS overwritten: it was
      // already unusable, and a timestamped chain would accumulate forever.
      const backup = `${file}.corrupt`;
      let saved: string | null = null;
      try { await fs.rename(file, backup); saved = backup; }
      catch (re) { console.warn(`plugins: could not preserve ${file} as ${backup}: ${errMsg(re)}`); }
      console.warn(`plugins: failed to read ${file}: ${errMsg(e)}`);
      loadNotices.push({ file: path.basename(file), reason: errMsg(e), backup: saved });
      return fallback;
    }
  }

  async function saveRegistry(): Promise<void> {
    onRegistryChange();
    await writeFileAtomic(registryFile(), JSON.stringify(persisted, null, 2) + '\n');
  }

  // runtime.json saves chain like exits.json: the passive death paths write it
  // detached, and a later write (or a fresh host's load) must never see an older
  // state land after a newer one.
  let runtimeSaving: Promise<void> = Promise.resolve();
  function saveRuntimeRecords(): Promise<void> {
    const next = runtimeSaving.catch(() => {}).then(() => writeFileAtomic(runtimeFile(), JSON.stringify(runtimeRecords, null, 2) + '\n'));
    runtimeSaving = next;
    return next;
  }

  function saveExits(): Promise<void> {
    const next = exitsSaving.catch(() => {}).then(() => writeFileAtomic(exitsFile(), JSON.stringify(exitRecords, null, 2) + '\n'));
    exitsSaving = next;
    return next;
  }

  // Registry first, then runtime, exits, tools, setup — the adopt pass reads
  // the first two, and a corrupt registry.json must produce its notice before
  // runtime.json's.
  async function load(): Promise<void> {
    // Reset first: a projectsRoot() swap or a retry after a failed init must
    // start clean, not inherit the previous pass's notices.
    loadNotices = [];
    staleToolsNotice = null;
    const registry = await loadJson(registryFile(), {});
    persisted = { plugins: dict(isRecord(registry) && isRecord(registry.plugins) ? registry.plugins : {}) };
    const runtime = await loadJson(runtimeFile(), {});
    runtimeRecords = dict(isRecord(runtime) ? runtime : {});
    exitRecords = sanitizeExits(await loadJson(exitsFile(), {}));
    reported = sanitizeReportedTools(await loadJson(toolsFile(), {}));
    setups = sanitizeSetups(await loadJson(setupFile(), {}));
    runningSetups.clear();
  }

  function sanitizeSetups(raw: unknown): Record<string, SetupRecord> {
    const out: Record<string, SetupRecord> = dict();
    if (!isRecord(raw) || Array.isArray(raw)) {
      loadNotices.push({ file: 'setup.json', reason: 'not an object keyed by project; ignored', backup: null });
      return out;
    }
    for (const [project, v] of Object.entries(raw)) {
      if (isSetupRecord(v)) out[project] = v as unknown as SetupRecord;
      else loadNotices.push({ file: 'setup.json', reason: `${project}: malformed setup record; dropped`, backup: null });
    }
    return out;
  }

  // Every stored set is re-validated as a report: one that no longer passes
  // (hand-edited, or a rule tightened since), or a key that is not a plugin id,
  // is dropped for that key alone, with a notice — the plugin then lists
  // nothing until its next start.
  function sanitizeReportedTools(raw: unknown): ReportedTools {
    const out: ReportedTools = dict();
    if (!isRecord(raw)) {
      loadNotices.push({ file: 'tools.json', reason: 'not an object keyed by plugin id; ignored', backup: null });
      return out;
    }
    for (const [id, v] of Object.entries(raw)) {
      const checked = !isSlug(id) ? { errors: ['not a plugin id'] }
        : isRecord(v) ? validateToolsReport({ tools: v.tools }, [])
        : { errors: ['not an object {tools, reportedAt}'] };
      if ('errors' in checked) {
        loadNotices.push({ file: 'tools.json', reason: `${id}: ${checked.errors[0]}; dropped`, backup: null });
        continue;
      }
      out[id] = { tools: checked.tools, reportedAt: isRecord(v) && typeof v.reportedAt === 'string' ? v.reportedAt : '' };
    }
    return out;
  }

  // A hand-edited or damaged exits.json must not throw at every reader of a
  // row: keep the well-formed entries per id, drop the rest, and say so.
  function sanitizeExits(raw: unknown): Record<string, ExitRecord[]> {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      loadNotices.push({ file: 'exits.json', reason: 'not an object keyed by plugin id; ignored', backup: null });
      return dict();
    }
    const out: Record<string, ExitRecord[]> = dict();
    let dropped = 0;
    for (const [id, v] of Object.entries(raw)) {
      const list = Array.isArray(v) ? v : [];
      const ok = list.filter(e => typeof e === 'object' && e !== null && !Array.isArray(e)) as ExitRecord[];
      dropped += (Array.isArray(v) ? list.length - ok.length : 1);
      if (ok.length) out[id] = ok;
    }
    if (dropped) loadNotices.push({ file: 'exits.json', reason: `${dropped} malformed exit entr${dropped === 1 ? 'y' : 'ies'} ignored`, backup: null });
    return out;
  }

  // ── registry.json ───────────────────────────────────────────────────
  function get(id: string): PersistedPluginRecord | undefined {
    const rec = own(persisted.plugins, id);
    return rec ? { ...rec } : undefined;
  }

  function has(id: string): boolean { return own(persisted.plugins, id) !== undefined; }

  function isEnabled(id: string): boolean { return own(persisted.plugins, id)?.enabled === true; }

  function autoStart(id: string): boolean { return own(persisted.plugins, id)?.autoStart === true; }

  function entries(): Array<[string, PersistedPluginRecord]> {
    return Object.entries(persisted.plugins).map(([id, rec]) => [id, { ...rec }]);
  }

  async function upsert(id: string, rec: PersistedPluginRecord): Promise<void> {
    persisted.plugins[id] = { ...rec };
    await saveRegistry();
  }

  async function setEnabled(id: string, enabled: boolean): Promise<void> {
    const rec = own(persisted.plugins, id);
    if (!rec) return;
    rec.enabled = enabled;
    await saveRegistry();
  }

  async function setAutoStart(id: string, on: boolean): Promise<void> {
    const rec = own(persisted.plugins, id);
    if (!rec) return;
    rec.autoStart = on;
    await saveRegistry();
  }

  async function setActiveVersion(id: string, v: ManifestSource): Promise<void> {
    const rec = own(persisted.plugins, id);
    if (!rec) return;
    rec.activeVersion = v;
    await saveRegistry();
  }

  // ── runtime.json ────────────────────────────────────────────────────
  function runtimeRecord(id: string): RuntimeRecord | undefined {
    const rec = own(runtimeRecords, id);
    return rec ? { ...rec } : undefined;
  }

  function runtimeIds(): string[] { return Object.keys(runtimeRecords); }

  async function recordStart(id: string, rec: RuntimeRecord): Promise<void> {
    runtimeRecords[id] = { ...rec };
    await saveRuntimeRecords();
  }

  async function clearRuntime(id: string): Promise<void> {
    delete runtimeRecords[id];
    await saveRuntimeRecords();
  }

  // ── exits.json ──────────────────────────────────────────────────────
  function exits(id: string): ExitRecord[] {
    return (own(exitRecords, id) ?? []).map(r => ({ ...r }));
  }

  // Never rejects: callers are detached (an exit event, a passive probe) or on a
  // path that must not fail for want of a history write, so a failed write is
  // warned here, naming its file.
  async function recordExit(id: string, rec: ExitRecord): Promise<void> {
    exitRecords[id] = [{ ...rec }, ...(own(exitRecords, id) ?? [])].slice(0, EXIT_HISTORY);
    try { await saveExits(); }
    catch (e) { console.warn(`plugins: exits.json write failed: ${errMsg(e)}`); }
  }

  // ── setup.json ──────────────────────────────────────────────────────
  // null deletes. Never rejects, like recordExit: the run it records has its
  // own outcome to report.
  async function recordSetup(project: string, rec: SetupRecord | null): Promise<void> {
    if (rec) setups[project] = copySetup(rec);
    else delete setups[project];
    if (rec && rec.result === null) runningSetups.add(project);
    else runningSetups.delete(project);
    const next = setupSaving.then(() => writeFileAtomic(setupFile(), JSON.stringify(setups, null, 2) + '\n'));
    setupSaving = next.catch(e => { console.warn(`plugins: setup.json write failed: ${errMsg(e)}`); });
    await setupSaving;
  }

  function setupRecord(project: string): SetupRecord | null {
    const rec = own(setups, project);
    return rec ? copySetup(rec) : null;
  }

  function setupStatus(project: string): PluginSetup | null {
    const rec = own(setups, project);
    if (!rec) return null;
    const { entryId, hook, command, startedAt, result } = rec;
    const state = !result ? (runningSetups.has(project) ? 'running' : 'interrupted')
      : result.code === 0 ? 'ok' : 'failed';
    return {
      entryId, hook, command, state, startedAt,
      finishedAt: result?.at ?? null, code: result?.code ?? null,
      tail: result && state !== 'ok' ? result.tail : null,
    };
  }

  // ── tools.json ──────────────────────────────────────────────────────
  function reportedTools(id: string): PluginMcpTool[] | undefined {
    return own(reported, id)?.tools.map(t => ({ ...t }));
  }

  const writeTools = (state: ReportedTools) => _writeToolsFile(toolsFile(), JSON.stringify(state, null, 2) + '\n');

  function toolsFileCurrent(): void {
    if (!staleToolsNotice) return;
    loadNotices = loadNotices.filter(n => n !== staleToolsNotice);
    staleToolsNotice = null;
  }

  // Puts tools.json back to the committed state after an unowned write. A
  // failed write is retried; if the retry fails too, the file holds a set no
  // start committed — memory stays right, and a notice on GET /api/plugins says
  // so until a later write of the committed state lands (a cc restart before
  // that would list the file's set).
  async function rollbackTools(id: string): Promise<void> {
    let last: unknown;
    for (let tryNo = 1; tryNo <= 2; tryNo++) {
      try { await writeTools(reported); toolsFileCurrent(); return; }
      catch (e) { last = e; console.warn(`plugins: tools.json rollback write ${tryNo}/2 failed: ${errMsg(e)}`); }
    }
    if (staleToolsNotice) loadNotices = loadNotices.filter(n => n !== staleToolsNotice);
    staleToolsNotice = {
      file: 'tools.json',
      reason: `${id}: tools.json holds the set of a start that was stopped (rollback failed: ${errMsg(last)}); cleared once a later tools.json write lands`,
      backup: null,
    };
    loadNotices.push(staleToolsNotice);
  }

  // The cache commit, all or nothing under `owns`: the caller's start still owns
  // the plugin. Checked before the write and again after it — a commit `owns`
  // stopped holding meanwhile leaves memory untouched and puts the file back
  // (rollbackTools). Memory changes only on a committed set. Never rejects: a
  // failed write is warned, naming its file, and the set still commits in
  // memory (valid, and in use). Commits are serialized through the tools.json
  // save chain.
  function commitReportedTools(id: string, tools: PluginMcpTool[], owns: () => boolean): Promise<boolean> {
    const run = async (): Promise<boolean> => {
      if (!owns()) return false;
      const next: ReportedTools = dict(reported);
      next[id] = { tools: tools.map(t => ({ ...t })), reportedAt: new Date().toISOString() };
      let written = false;
      try { await writeTools(next); written = true; }
      catch (e) { console.warn(`plugins: tools.json write failed: ${errMsg(e)}`); }
      await _afterToolsWrite?.(id);
      if (!owns()) {
        await rollbackTools(id);
        return false;
      }
      reported = next;
      if (written) toolsFileCurrent();
      return true;
    };
    const committed = toolsSaving.then(run);
    toolsSaving = committed.then(() => {}, () => {});
    return committed;
  }

  // Variant for the two passive death paths (a supervisor exit event, a dead pid
  // noticed by a probe): the record is dropped synchronously and a failed write
  // is warned rather than thrown. The returned promise settles when the write
  // has landed, for a caller that wants the file current before it reports.
  function clearRuntimeDetached(id: string): Promise<void> {
    delete runtimeRecords[id];
    return saveRuntimeRecords().catch(e => console.warn(`plugins: runtime.json write failed: ${errMsg(e)}`));
  }

  // Adopt-don't-drain, persistence half. The caller supplies the liveness
  // predicate (which needs the discovery catalog and a health probe, neither of
  // which lives here) and gets back the ids it should mark ready; everything
  // rejected is cleared, in ONE write and only when something actually changed.
  async function adopt({ isAdoptable }: { isAdoptable: (id: string, rec: RuntimeRecord) => Promise<boolean> }): Promise<string[]> {
    const adopted: string[] = [];
    let dirty = false;
    for (const [id, rec] of Object.entries(runtimeRecords)) {
      if (await isAdoptable(id, { ...rec })) {
        adopted.push(id);
      } else {
        delete runtimeRecords[id];
        dirty = true;
      }
    }
    if (dirty) await saveRuntimeRecords();
    return adopted;
  }

  function notices(): Array<{ file: string; reason: string; backup: string | null }> {
    return [...loadNotices];
  }

  return {
    load,
    get, has, isEnabled, autoStart, entries, upsert, setEnabled, setAutoStart, setActiveVersion,
    runtimeRecord, runtimeIds, recordStart, clearRuntime, clearRuntimeDetached, adopt,
    exits, recordExit,
    recordSetup, setupRecord, setupStatus,
    reportedTools, commitReportedTools,
    notices,
  };
}
